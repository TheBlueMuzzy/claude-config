// Shared helpers for the BMUZ hooks (F68). Each hook script reads the tool call Claude Code sends on stdin,
// decides, and answers with JSON on stdout. Plain Node, no packages — runs the same on the PC and the laptop.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, isAbsolute, relative } from 'node:path'

// The tool call Claude Code sends: { cwd, tool_name, tool_input: { command | file_path }, ... }
let given = {} // kept for the firing log (which event, which project)
export function readInput() {
  try {
    given = JSON.parse(readFileSync(0, 'utf8')) // 0 = stdin
    return given
  } catch {
    return {}
  }
}

// --- answers ---------------------------------------------------------------
// Every answer goes out through say(), so every one is logged (F181) — a hook never writes stdout itself.

// Stop a tool call before it runs. Claude sees the reason.
export function deny(reason) {
  say({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })
  process.exit(0)
}

// Before a tool call runs: show Muzzy a permission prompt with the reason, so he decides (F78). Not a refusal.
export function ask(reason) {
  say({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason } })
  process.exit(0)
}

// After a tool ran: show Claude a message next to the result (the tool has already happened).
export function tellClaude(reason) {
  say({ decision: 'block', reason })
  process.exit(0)
}

// Any hook answer (the JSON Claude Code reads on stdout), logged as one line. Doesn't exit.
export function say(answer) {
  process.stdout.write(JSON.stringify(answer))
  const out = answer.hookSpecificOutput || {}
  const kind = out.permissionDecision || (answer.decision === 'block' ? 'block' : 'context') // deny | ask | block | context
  logFiring(kind, out.permissionDecisionReason || answer.reason || out.additionalContext || answer.systemMessage || '', out.hookEventName)
}

// A session-start script's note (crash-news, live-ping, producer-notes): plain text, which Claude reads as context.
export function tellSession(text) {
  console.log(text)
  logFiring('context', text.trim(), 'SessionStart', process.argv[2] || '.')
}

// --- the firing log (F181) -------------------------------------------------------
// One JSON line per answer in ~/.claude/logs/bmuz-hooks.jsonl (BMUZ_FIRE_LOG = tests), for the audit and /checkup:
// which hook spoke, how, where, and what it said. Silent passes aren't logged. Past ~5 MB the file becomes
// bmuz-hooks.1.jsonl (the one before is dropped). Logging must never change an answer: any error is swallowed.
// `rule` = the rule id(s) that answered (F184 — the runner sets it; "GG2", or "HC1,HC2" for one combined answer).
export const FIRE_LOG_MAX = 5_000_000
let firingRule = ''
export function setFiringRule(id) { firingRule = id || '' }
export function logFiring(kind, text, event, dir) {
  try {
    const file = fireLogFile()
    const hook = basename(process.argv[1] || 'unknown').replace(/\.mjs$/, '')
    const line = { t: new Date().toISOString(), hook, rule: firingRule, event: given.hook_event_name || event || '', kind, project: projectName(dir || given.cwd || process.cwd()), text: String(text).slice(0, 300), src: 'live' }
    mkdirSync(dirname(file), { recursive: true })
    try { if (statSync(file).size > FIRE_LOG_MAX) renameSync(file, file.replace(/\.jsonl$/, '.1.jsonl')) } catch {}
    appendFileSync(file, JSON.stringify(line) + '\n')
  } catch {}
}
const fireLogFile = () => process.env.BMUZ_FIRE_LOG || join(homedir(), '.claude', 'logs', 'bmuz-hooks.jsonl')

// F187 — did a refusal change anything? The runner calls this after every PreToolUse answer. A refusal is noted (one
// small file per hook beside the log); when the SAME tool call (word for word, same session) then goes through within
// 2 minutes, a "waved" line names the rule. The /checkup removal pass counts them: a rule whose refusals are mostly
// waved through either had its fix made elsewhere (a gate doing its job) or changed nothing (crying wolf) — a
// proposal for Muzzy, never a cut by itself. Like the log, it never changes an answer.
export function noteRefusal(hook, input, answer) {
  try {
    const file = join(dirname(fireLogFile()), `bmuz-refused-${hook}.json`)
    const act = createHash('sha1').update(`${input.tool_name}|${JSON.stringify(input.tool_input || {})}`).digest('hex').slice(0, 12)
    const session = input.session_id || ''
    if (answer?.kind === 'deny') {
      mkdirSync(dirname(file), { recursive: true })
      return writeFileSync(file, JSON.stringify({ t: Date.now(), session, act, rule: answer.rule || '' }))
    }
    if (answer || !existsSync(file)) return
    const last = JSON.parse(readFileSync(file, 'utf8'))
    if (last.session !== session || last.act !== act) return
    unlinkSync(file)
    const after = Math.round((Date.now() - last.t) / 1000)
    if (after > 120) return
    setFiringRule(last.rule)
    logFiring('waved', `the same ${input.tool_name} call went through ${after} s after ${last.rule} refused it`, 'PreToolUse', input.cwd)
  } catch {}
}

// The project a folder belongs to: the name of the nearest folder holding .git, else the folder's own name.
export function projectName(dir) {
  let at = resolve(dir)
  for (;;) {
    if (existsSync(join(at, '.git'))) return basename(at)
    const up = dirname(at)
    if (up === at) return basename(resolve(dir))
    at = up
  }
}

// --- Stop hooks: sent back until it's done, not just once (F80) ---------------------
// A Stop hook with problems sends Claude back — again on the next stop if they're still there (the old "exit when
// stop_hook_active" let a second miss through) — up to `max` times in a row, then lets the turn end so nothing loops
// forever (Claude has been told 3 times by then). No problems → the count starts over. One count per hook per session.
export function stopVerdict(hook, input, problems, { max = 3 } = {}) {
  const dir = process.env.BMUZ_CTX_DIR || join(homedir(), '.claude', 'ctx') // (tests use their own folder)
  const counter = join(dir, `${input.session_id || 'session'}.${hook}.sent`)
  if (!problems) {
    try { unlinkSync(counter) } catch {}
    return
  }
  let sent = 0
  try { sent = parseInt(readFileSync(counter, 'utf8'), 10) || 0 } catch {}
  if (sent >= max) { try { unlinkSync(counter) } catch {} ; return }
  try { mkdirSync(dir, { recursive: true }); writeFileSync(counter, String(sent + 1)) } catch {}
  say({ decision: 'block', reason: problems })
}

// --- secrets inside files (security pass 2026-12-07) ------------------------------
// Keys and tokens that have a fixed, recognisable shape (security pass 2026-12-07). Only shapes that are almost never
// anything else — this list blocks commits (GG6) and releases (release.mjs), so a false alarm costs real time.
// [pattern, plain name]. Test files are skipped by SECRET_SCAN_SKIP (they carry fake keys on purpose).
export const SECRET_PATTERNS = [
  [/AKIA[0-9A-Z]{16}/, 'an AWS access key'],
  [/-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, 'a private key'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}/, 'a GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{40,}/, 'a GitHub token'],
  [/\bsk-ant-[A-Za-z0-9_-]{24,}/, 'an Anthropic API key'],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/, 'an API secret key'],
  [/\b[rs]k_live_[A-Za-z0-9]{20,}/, 'a Stripe live secret key'],
  [/\bwhsec_[A-Za-z0-9]{24,}/, 'a webhook signing secret'],
  [/\bAIza[0-9A-Za-z_-]{35}/, 'a Google API key'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
]
export const SECRET_SCAN_SKIP = /(^|\/)(tests?|__tests__|fixtures?|node_modules)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.(png|jpe?g|webp|gif|avif|mp3|ogg|wav|m4a|flac|woff2?|ttf|otf|glb|gltf|fbx|obj|zip|pdf|ico|map)$/i
// The first key shape found in a piece of text → its plain name, else null.
export function secretIn(text) {
  for (const [re, what] of SECRET_PATTERNS) if (re.test(text)) return what
  return null
}

// --- files that must never be committed (F78) ------------------------------------
// One list for guard-git (refuses the commit), save.mjs (refuses the save) and GE12 (refuses reading it): .env files,
// keys (*.pem, *.key, ssh's id_rsa / id_ed25519 / id_ecdsa / id_dsa — not the .pub halves), credentials.json and
// .credentials.json, client_secret*.json, secrets.json, wrangler's local secrets (.dev.vars), and Playwright's
// leftovers (.playwright-mcp/). Any name ending in .example / .sample / .template is fine (.env.production.example), and so is a
// TypeScript declaration (.env.d.ts).
// Any case (.ENV, server.PEM — Windows doesn't care). Paths with forward slashes. (F238 fix pass, review 2026-12-01)
export const NEVER_COMMIT = /^(?!.*\.(example|sample|template|d\.ts)$)(?:.*\/)?(\.env(\.[^/]*)?|[^/]*\.pem|[^/]*\.key|\.?credentials\.json|client_secret[^/]*\.json|secrets\.json|\.dev\.vars|id_(rsa|ed25519|ecdsa|dsa)|\.playwright-mcp(\/.*)?)$/i

// --- reading the conversation log (Stop hooks) ----------------------------------

// Muzzy is stopping or switching machines (session-moments reminds, stop-unsaved guards — F80).
export const STOPPING = /\b(going to bed|off to bed|heading to bed|bed ?time|good ?night|switching (machines|computers|to (the|my) (laptop|pc|desktop))|done for (now|today|tonight|the (day|night))|signing off|calling it a (day|night)|that'?s it for (now|today|tonight)|logging off)\b|\bi'?m (done|off|out)( for (now|today|tonight))?[\s.!]*$/i

// Muzzy asks a DECISION question — a structure, process or design choice ("should I…", "is it better…", "split…").
// Muzzy, 2026-11-04: "I don't want you making a decision with only half of a perspective… challenge your own
// decisions and think long term, as well as check options against researched standards with big and indie studios,
// coding goals, and my goals." (Claude recommended splitting BMUZ from the framework just because Muzzy raised it.)
// session-moments gives the brief before Claude answers; handoff-check wants the Weighed block when Claude picks.
export const DECIDING = /\b(should (i|we|it|this|that|they)|shall (i|we)|is (it|this|that) (better|worth|smart|wise|a good idea)|would (it|that) be better|better (to|if|off)|worth (it|doing)|what if|instead of|or (should|would|keep|leave)|(split|separate|merge|combine|move) (them|it|this|these)|keep (them|it) (together|separate)|pros and cons|trade-?offs?|which (is better|one|way|approach))\b/i
export const DECISION_BRIEF = [
  'This is a DECISION question (Muzzy 2026-11-04: "I don\'t want you making a decision with only half of a perspective"). Before you answer:',
  '1. Why it\'s this way now: check the record FIRST (STATE Key facts, BMUZ-PLAN.md, TDD Decisions, git log, archived sprints) and cite it — assume there was a reason. Muzzy naming an option is a question, not a direction.',
  '2. Long term: what this costs or saves in 3 months, across every game and both machines.',
  '3. Standards: how big studios and indie teams handle it (research when unsure — say what you looked up).',
  '4. Muzzy\'s goals: CLAUDE.md, BMUZ-PLAN mission, the GDD — focus, one thing at a time, simple over clever.',
  '5. Against my pick: the strongest case for the other option, then whether it changes the pick.',
  'If you recommend something, the answer carries a short **Weighed:** block — one bullet each: Why it\'s this way now · Long term · Standards · Your goals · Against my pick (handoff-check sends it back without one).',
].join('\n')
const WEIGHED_PARTS = ["Why it's this way", 'Long term', 'Standards', 'Your goals', 'Against my pick']
// A pick after a decision question needs the Weighed block, and its "why it's this way" names what was checked
// (a file, a commit, or quoted words). Returns the problem in words, or ''.
export function weighedProblem(said, answer) {
  if (!DECIDING.test(said || '') || !/my pick|I recommend|my recommendation|recommend(ation)?:/i.test(answer || '')) return ''
  // the block = the label at the START of a line (its first real use named "**Weighed:** block" in a Done sentence),
  // up to the next bold label that starts a line
  const block = (/(?:^|\n)\*\*Weighed:?\*\*:?([\s\S]*?)(?=\n\*\*[A-Z][^*\n]*:?\*\*|$(?![\s\S]))/.exec(answer)?.[1] || '').replace(/[’‘]/g, "'")
  const missing = WEIGHED_PARTS.filter(part => !block.toLowerCase().includes(part.toLowerCase()))
  // the "why" bullet with its sub-lines — up to the next part's line (F185: a source named on an indented line under
  // "Why it's this way now" was missed, because only the first line was read)
  const lines = block.split('\n')
  const at = lines.findIndex(line => /why it'?s this way/i.test(line))
  const next = lines.findIndex((line, i) => i > at && WEIGHED_PARTS.slice(1).some(part => line.toLowerCase().includes(part.toLowerCase())))
  const why = at < 0 ? '' : lines.slice(at, next < 0 ? undefined : next).join('\n')
  const sourced = /[\w-]+\.(md|mjs|js|ts|tsx|json|sh)\b|\b[0-9a-f]{7,40}\b|["“`]|\bcommit\b|\bsprint \d+/i.test(why)
  if (!missing.length && sourced) return ''
  return `Muzzy asked a decision question and this answer picks without weighing it (Muzzy, 2026-11-04: "I don't want you making a decision with only half of a perspective"). Add a short **Weighed:** block, one bullet each — ${WEIGHED_PARTS.join(' · ')}${missing.length ? ` (missing: ${missing.join(', ')})` : ''}${sourced ? '' : '; "Why it\'s this way now" names what you checked (a file, a commit or quoted words)'}. Check the record before you write it — if the weighing changes the pick, change the pick.`
}

// Muzzy's own words — a helper's report or a background-task notice arrives as a "prompt" too (2026-10-18: a review
// report saying "shutting down" fired the stopping reminder).
export const fromMuzzy = (text) => !/<(system-reminder|task-notification|agent-message)\b/.test(text || '')

// --- report-only mode (F185, audit §5 #1) ----------------------------------------
// Muzzy, 2026-11-01: "assess / analyze / tell me what's going on" = report only — read, reproduce, report with options;
// no edits, no commits, no publishing until he picks. session-moments (SM4) sets the flag when his message asks that way;
// guard-edits (GE10) refuses edits outside the scratch folders, commits, pushes and deploys while it's set; his next
// message decides again. The word list is kept tight on purpose: a false alarm here would stop real work.
export const REPORT_ONLY = /\b(assess|analy[sz]e)\b|\btell me what'?s (going on|happening|wrong)\b|\bwhat'?s going on\b|\bwhat is going on\b|\bwhat do you think\b|\breport only\b|\bjust (report|look|tell me)\b|\bdon'?t (change|edit|fix|touch) anything\b/i
// …unless the same message also says to act ("analyze it and fix it", "what do you think? go ahead")
export const GO_AHEAD = /\b(fix|fixes|build (it|this|that)|implement|go ahead|do it|go for it|make it|change it|update it|add it|let'?s go|lets go|apply|commit|ship|deploy|approved?|proceed|just go)\b/i
export function asksReportOnly(prompt) {
  const text = String(prompt || '').replace(/<command-[a-z]+>[\s\S]*?<\/command-[a-z]+>/g, '') // a /skill's own text isn't his ask
  if (!fromMuzzy(prompt) || /<command-name>/.test(prompt || '')) return false
  // a long message is a brief (a helper's task, a pasted plan), not a quick "assess this" — measured on 822 past
  // messages: each long one that matched was a helper's brief that went on to build (F185)
  if (text.length > 600) return false
  return REPORT_ONLY.test(text) && !GO_AHEAD.test(text.replace(/\bdon'?t (change|edit|fix|touch) anything\b/gi, ''))
}
export function reportOnlyFlag(session) {
  const dir = process.env.BMUZ_CTX_DIR || join(homedir(), '.claude', 'ctx') // (tests use their own folder)
  return join(dir, `${session || 'session'}.report-only`)
}

// Wording slips in a hand-off (handoff-check's wording rules) aren't sent back — that showed Muzzy the same message
// twice (2026-11-06: "why do I get double messages like this?"). They wait here and reach Claude with Muzzy's next
// message (session-moments SM5), so the next hand-off is right.
export function wordingNoteFile(session) {
  const dir = process.env.BMUZ_CTX_DIR || join(homedir(), '.claude', 'ctx')
  return join(dir, `${session || 'session'}.wording-slips`)
}

// What Claude did since the last message: { startedAt, tools: [{ name, input, cwd }], lastText, muzzySaid } —
// muzzySaid = the text of Muzzy's own latest message (helper reports skipped), even from an earlier turn.
export function readTurn(path) {
  let entries = []
  try {
    entries = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => {
      try { return JSON.parse(line) } catch { return null }
    }).filter(Boolean)
  } catch {
    return { startedAt: null, tools: [], lastText: null, muzzySaid: '' }
  }
  let start = -1
  let muzzySaid = ''
  entries.forEach((entry, i) => {
    if (!isPrompt(entry)) return
    start = i
    const text = promptText(entry)
    if (fromMuzzy(text)) muzzySaid = text
  })
  const tools = []
  let lastText = null
  for (const entry of entries.slice(start + 1)) {
    if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) continue
    for (const block of entry.message.content) {
      if (block.type === 'text') lastText = block.text
      if (block.type === 'tool_use') tools.push({ name: block.name, input: block.input || {}, cwd: entry.cwd })
    }
  }
  return { startedAt: start >= 0 ? entries[start].timestamp || null : null, tools, lastText, muzzySaid }
}

function promptText(entry) {
  const content = entry.message?.content
  return typeof content === 'string' ? content : content.map(block => block.text || '').join('\n')
}

// A message from Muzzy (or a helper's report) starts a turn; tool results don't.
function isPrompt(entry) {
  if (entry.type !== 'user' || entry.isMeta) return false
  const content = entry.message?.content
  if (typeof content === 'string') return true
  return Array.isArray(content) && content.length > 0 && content.every(block => block.type === 'text')
}

// Did a tool call change files or commit?
export const isCommit = (tool) => (tool.name === 'Bash' || tool.name === 'PowerShell') && /\bgit\b[^\n]*\bcommit\b/.test(tool.input.command || '')
export const isFileEdit = (tool) => ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool.name)

// Did the turn do real work (F185 — hand-off card rule HC1)? A file edit that isn't throwaway (the session scratchpad,
// ~/Documents/dev/.scratch, Claude's memory folder), or a real `git commit` (read with the command parser — the word
// "commit" in a grep or a message isn't one), or a BMUZ script that commits (save / release / merge / archive-sprint).
// Audit 2026-11: 16 of HC1's 220 send-backs came from scratchpad-only writes or "commit" in a search.
const NOT_WORK = /[\\/](scratchpad|\.scratch|memory)([\\/]|$)/i
export function didWork(turn) {
  return turn.tools.some(tool => {
    if (isFileEdit(tool)) return !NOT_WORK.test(tool.input.file_path || tool.input.notebook_path || '')
    if (tool.name !== 'Bash' && tool.name !== 'PowerShell') return false
    const command = tool.input.command || ''
    if (gitCalls(command, tool.cwd).some(c => c.sub === 'commit' && !c.args.includes('--dry-run'))) return true
    return commands(command, tool.cwd).some(({ words }) => /^node(\.exe)?$/i.test(words[0] || '') && words.some(w => /(^|[\\/])(save|release|merge|archive-sprint)\.mjs$/.test(w)))
  })
}

// --- reading a shell command --------------------------------------------------

// Bash heredoc bodies (`<<'EOF'` … `EOF`) are text — usually a commit message — never commands. Drop them.
export function dropHeredocs(text) {
  const lines = text.split('\n')
  const out = []
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i])
    const tags = [...lines[i].matchAll(/<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/g)].map(m => m[2])
    for (const tag of tags) {
      while (i + 1 < lines.length && lines[i + 1].trim() !== tag) i++
      if (i + 1 < lines.length) i++ // the closing tag line
    }
  }
  return out.join('\n')
}

// Split a command line into tokens, keeping quoted parts together. Separators (&&, ||, ;, |, &, newline, brackets)
// become their own token so we can tell where one command ends and the next begins.
export function tokenize(raw) {
  const text = dropHeredocs(raw)
  const tokens = []
  let word = ''
  let quote = null
  const push = () => { if (word !== '') tokens.push(word); word = '' }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (quote === '"' && ch === '\\' && (text[i + 1] === '"' || text[i + 1] === '\\')) { word += text[++i]; continue }
      if (ch === quote) quote = null
      else word += ch
      continue
    }
    // PowerShell here-string @' … '@ / @" … "@ → one word (a message, not commands)
    if (ch === '@' && (text[i + 1] === "'" || text[i + 1] === '"') && word === '') {
      const close = text.indexOf(`\n${text[i + 1]}@`, i + 2)
      word += text.slice(i + 2, close < 0 ? text.length : close)
      i = close < 0 ? text.length : close + 2
      continue
    }
    if (ch === '\\' && (text[i + 1] === '"' || text[i + 1] === "'")) { word += text[++i]; continue }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === ' ' || ch === '\t') { push(); continue }
    const two = text.slice(i, i + 2)
    if (two === '&&' || two === '||') { push(); tokens.push(two); i++; continue }
    if (';|&\n\r(){}'.includes(ch)) { push(); tokens.push(';'); continue } // & = background / PowerShell call operator
    word += ch
  }
  push()
  return tokens
}

const SEPARATORS = new Set(['&&', '||', ';'])
// words that just run the next one — and bash's loop / if keywords (`for b in x; do git branch -D $b; done` hid the git
// call behind "do" — F185)
const PREFIXES = new Set(['command', 'sudo', 'exec', 'time', 'nohup', 'env', '$', 'do', 'then', 'else', 'elif', 'if', 'while', 'until', '!'])

// Each simple command in a command line, with the folder it runs in: [{ dir, words }].
// Follows `cd x &&` / `Set-Location x;`, skips `FOO=bar` and `sudo`/`command` in front.
export function commands(command, startDir) {
  const list = []
  let dir = startDir
  let segment = []
  const finish = () => {
    let words = segment
    segment = []
    while (words.length && (PREFIXES.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) words = words.slice(1)
    if (!words.length) return
    const first = words[0].toLowerCase()
    if (first === 'cd' || first === 'set-location' || first === 'pushd' || first === 'sl') {
      const target = words.slice(1).find(w => !w.startsWith('-'))
      if (target) dir = toDir(target, dir)
      return
    }
    list.push({ dir, words })
  }
  for (const token of tokenize(command)) {
    if (SEPARATORS.has(token)) finish()
    else segment.push(token)
  }
  finish()
  return list
}

// Every git call in a command line, with the folder it will run in:
// [{ dir, sub: 'push', args: ['origin', 'main'] }]. Also follows `git -C x`.
export function gitCalls(command, startDir) {
  const calls = []
  for (const { dir, words } of commands(command, startDir)) {
    const first = words[0].toLowerCase()
    if (!/^git(\.exe)?$/.test(first) && !/[\\/]git(\.exe)?$/.test(first)) continue
    let gitDir = dir
    let i = 1
    while (i < words.length && words[i].startsWith('-')) {
      if (words[i] === '-C' && words[i + 1]) { gitDir = toDir(words[i + 1], gitDir); i += 2; continue }
      if (words[i] === '-c' && words[i + 1]) { i += 2; continue }
      i++
    }
    if (i < words.length) calls.push({ dir: gitDir, sub: words[i], args: words.slice(i + 1) })
  }
  return calls
}

// The files a `git commit` (calls[index]) will include: staged files, plus changed tracked files with -a / --all.
// A hook runs before the WHOLE command line, so in `git add -A && git commit` nothing is staged yet:
// a `git add` earlier on the line counts every changed and new file too. Paths are relative to the repo root.
export function commitFiles(calls, index, root) {
  const { dir, args } = calls[index]
  const all = args.includes('-a') || args.includes('--all') || args.some(a => /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a) && !a.startsWith('--'))
  const addFirst = calls.slice(0, index).some(call => call.sub === 'add' || call.sub === 'stage')
  const files = new Set((git(root, 'diff', '--cached', '--name-only', '--diff-filter=ACMR') || '').split('\n'))
  const paths = commitPaths(args) // `git commit -m x src/a.ts` commits that file as it is now
  if (paths.length) for (const f of (git(dir, 'diff', 'HEAD', '--name-only', '--', ...paths) || '').split('\n')) files.add(f)
  if (all || addFirst) for (const f of (git(root, 'diff', '--name-only', '--diff-filter=ACMR') || '').split('\n')) files.add(f)
  if (addFirst) for (const f of (git(root, 'ls-files', '--others', '--exclude-standard') || '').split('\n')) files.add(f)
  // `printf … > src/a.ts && git add src/a.ts && git commit`: the file doesn't exist yet when the hook looks — the
  // paths named on that `git add` count too (found in a real try, 2026-10-18)
  for (const call of calls.slice(0, index)) {
    if (call.sub !== 'add' && call.sub !== 'stage') continue
    for (const a of call.args) if (!a.startsWith('-') && a !== '.' && a !== '*') files.add(relative(root, resolve(call.dir, a)).split('\\').join('/'))
  }
  files.delete('')
  return [...files]
}

// File paths named on `git commit` (everything that isn't an option or an option's value).
function commitPaths(args) {
  const WITH_VALUE = new Set(['-m', '-F', '-C', '-c', '-t', '--author', '--date', '--file', '--message', '--template',
    '--reuse-message', '--reedit-message', '--fixup', '--squash', '--trailer', '--cleanup', '--pathspec-from-file'])
  const paths = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { paths.push(...args.slice(i + 1)); break }
    if (WITH_VALUE.has(a)) { i++; continue }
    if (a.startsWith('-')) {
      if (/^-[a-zA-Z]+$/.test(a) && /[mFCct]$/.test(a)) i++ // -am "message"
      continue
    }
    paths.push(a)
  }
  return paths
}

// The first line of a commit's message: from -m / -am / --message, or a heredoc / here-string body in the raw command.
export function commitMessage(rawCommand, args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if ((a === '-m' || a === '--message' || (/^-[a-zA-Z]+$/.test(a) && a.endsWith('m'))) && args[i + 1] && !args[i + 1].startsWith('$')) return args[i + 1].replace(/^\s+/, '').split(/\r?\n/)[0] // a here-string starts with a line break
    if (a.startsWith('--message=')) return a.slice(10).split('\n')[0]
  }
  const body = rawCommand.match(/<<-?\s*['"]?[A-Za-z_]\w*['"]?[^\n]*\n([^\n]*)/) || rawCommand.match(/@['"]\r?\n([^\n]*)/)
  return body ? body[1] : ''
}

export function toDir(target, from) {
  let t = target.replace(/^~(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || '~')
  t = t.replace(/^\$HOME(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || '')
  t = t.replace(/^\$env:USERPROFILE(?=$|[\\/])/i, process.env.USERPROFILE || '')
  t = t.replace(/^\/([a-zA-Z])\//, '$1:/') // Git Bash /c/Users → c:/Users
  return isAbsolute(t) ? t : resolve(from || '.', t)
}

// --- STATE Log ---------------------------------------------------------------

// STATE's Log keeps the newest 10 entries; older ones go to the top of .planning/archive/log.md, newest first (F117 —
// shared by the plan-lint hook and save.mjs). Takes both files' text (archive null = no file yet) and returns
// { moved, state, archive }: moved = entries taken out of STATE (0 = nothing to do, texts unchanged).
// Only the moved rows leave STATE — every other byte stays, CRLF too. The archive keeps its own line endings
// (a new one gets STATE's) and its header line, and an entry it already has isn't added twice.
export const LOG_KEEP = 10
export const LOG_ARCHIVE_HEADER = '# Log archive (newest first)'
export function trimLog(stateText, archiveText) {
  const lines = stateText.split('\n') // each line keeps its own "\r"
  const start = lines.findIndex(l => /^## Log\b/.test(l))
  if (start < 0) return { moved: 0, state: stateText, archive: archiveText }
  let end = lines.findIndex((l, n) => n > start && /^## /.test(l)); if (end < 0) end = lines.length
  // an entry is its "- " line plus any indented lines it wraps onto
  const entries = []
  for (let n = start + 1; n < end; n++) {
    if (/^- /.test(lines[n])) entries.push({ rows: [n] })
    else if (/^\s+\S/.test(lines[n]) && entries.length) entries.at(-1).rows.push(n)
  }
  const old = entries.slice(LOG_KEEP)
  if (!old.length) return { moved: 0, state: stateText, archive: archiveText }
  const cr = (text) => (/\r\n/.test(text) ? '\r' : '')
  const base = archiveText?.trim() ? archiveText : `${LOG_ARCHIVE_HEADER}${cr(stateText)}\n`
  const bare = (line) => line.replace(/\r$/, '')
  const archiveLines = base.split('\n')
  const have = new Set(archiveLines.map(bare))
  const adding = old.filter(e => !have.has(bare(lines[e.rows[0]]))).flatMap(e => e.rows.map(n => bare(lines[n]) + cr(base)))
  const drop = new Set(old.flatMap(e => e.rows))
  // new lines go just above the archive's newest entry (its first "- " line), so whatever sits above that — a header,
  // an intro line, or nothing (an archive made by hand with no header) — stays on top; no entries yet → at the end
  let at = archiveLines.findIndex(l => /^- /.test(l))
  if (at < 0) {
    at = archiveLines.at(-1) === '' ? archiveLines.length - 1 : archiveLines.length
    if (at === archiveLines.length) { archiveLines[at - 1] += cr(base); archiveLines.push('') } // no final line break → add one
  }
  archiveLines.splice(at, 0, ...adding)
  return {
    moved: old.length,
    state: lines.filter((_, n) => !drop.has(n)).join('\n'),
    archive: adding.length ? archiveLines.join('\n') : archiveText,
  }
}

// --- git ---------------------------------------------------------------------

// Run git in a folder; returns its output, or null if it failed.
export function git(dir, ...args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return null
  }
}

// One hash for "the code as it is now": committed code files + uncommitted changes + new files. Docs left out.
// A green `npm run check:fast` is recorded against it in <git dir>/bmuz-last-green (stop-check-fast, save.mjs), so
// unchanged code never runs the check twice.
export function codeFingerprint(dir) {
  // (version.json too: /save bumps its build number, which isn't a code change — review: check:fast ran twice per save)
  const isDocs = f => f.startsWith('.planning/') || f.endsWith('.md') || f === 'version.json'
  const hash = createHash('sha256')
  const tree = (git(dir, 'ls-tree', '-r', 'HEAD') || '').split('\n').filter(line => !isDocs(line.split('\t')[1] || ''))
  hash.update(tree.join('\n'))
  const changed = (git(dir, 'diff', 'HEAD', '--name-only') || '').split('\n').filter(f => f && !isDocs(f))
  if (changed.length) hash.update(git(dir, 'diff', 'HEAD', '--', ...changed) || '')
  const added = (git(dir, 'ls-files', '--others', '--exclude-standard') || '').split('\n').filter(f => f && !isDocs(f))
  for (const f of added) hash.update(f + (git(dir, 'hash-object', '--', f) || ''))
  return hash.digest('hex')
}

// `npm run check:fast` with a time limit → { code, output, timedOut }. On a timeout the WHOLE process tree is ended
// (on Windows npm's vitest / vite children outlive a plain kill — they'd hold ports and files). stop-check-fast,
// commit-typecheck.
// One check:fast at a time per project, across every session and tool (stop-check-fast, commit-typecheck, save.mjs,
// release.mjs). Goops 2026-10-19: two runs at once both build into dist/ and break each other — since F80 the check
// runs from many places, so two Claude sessions in one game could collide. Waits up to `waitMs` for the other run;
// returns a release() to call when done, or null if it's still busy. A lock left by a dead process (or 15+ min old) is
// taken over. The caller then re-reads the green record: the run it waited on may have just passed this exact code.
export function holdCheckLock(root, waitMs) {
  const lock = join(resolve(root, git(root, 'rev-parse', '--git-dir') || '.git'), 'bmuz-check.lock')
  const deadline = Date.now() + (Number(process.env.BMUZ_LOCK_WAIT_MS) || waitMs) // (env = tests only)
  const nap = new Int32Array(new SharedArrayBuffer(4))
  for (;;) {
    try {
      writeFileSync(lock, `${process.pid} ${Date.now()}`, { flag: 'wx' })
      // the check:fast this starts takes the same lock itself (framework F178 — scripts/checkLock.mjs): tell it the
      // lock is ours, or it waits on us forever
      process.env.BMUZ_CHECK_LOCK_HELD = String(process.pid)
      const release = () => { delete process.env.BMUZ_CHECK_LOCK_HELD; try { if (readFileSync(lock, 'utf8').startsWith(`${process.pid} `)) unlinkSync(lock) } catch {} }
      process.on('exit', release)
      return release
    } catch (error) {
      if (error.code !== 'EEXIST') return () => {} // can't lock (read-only .git?) — run anyway, as before
    }
    let pid = 0, since = 0
    try { [pid, since] = readFileSync(lock, 'utf8').split(' ').map(Number) } catch { continue }
    if (!isAlive(pid) || Date.now() - since > 15 * 60_000) { try { unlinkSync(lock) } catch {} ; continue }
    if (Date.now() >= deadline) return null
    Atomics.wait(nap, 0, 0, 1000) // a second, then look again
  }
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

export function runCheckFast(dir, limitMs) {
  return new Promise(done => {
    const child = spawn('npm run check:fast', { cwd: dir, shell: true })
    let output = ''
    child.stdout.on('data', d => { output += d })
    child.stderr.on('data', d => { output += d })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        else child.kill('SIGKILL')
      } catch { /* already gone */ }
    }, limitMs)
    child.on('close', code => { clearTimeout(timer); done({ code: timedOut ? -1 : code, output, timedOut }) })
  })
}

// The branch that holds finished work: origin's default, else main, else master.
export function defaultBranch(dir) {
  const head = git(dir, 'symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD')
  if (head) return head.replace(/^origin\//, '')
  for (const name of ['main', 'master']) {
    if (git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`) !== null) return name
  }
  return null
}

// Is every commit of `ref` already inside `target`? (Then deleting `ref` loses nothing.)
export function isMergedInto(dir, ref, target) {
  try {
    execFileSync('git', ['-C', dir, 'merge-base', '--is-ancestor', ref, target], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// --- live addresses (F82) ----------------------------------------------------

// STATE's live game page: the first `Live: https://…` (bold or not, own line or "·"-joined). null = nothing hosted.
export function liveUrl(state) {
  return trimUrl(((state || '').match(/\bLive:\*{0,2}[ \t]*(https?:\/\/[^\s)>,`]+)/) || [])[1])
}
// Markdown and sentence ends stuck to an address ("**Live: https://a.io/g/**", "…/g/.") aren't part of it (review F82)
const trimUrl = (url) => (url ? url.replace(/[*.,;:'"\]]+$/, '') : null)

// The online room server's health address: a `Rooms: https://…` line wins; otherwise the *.workers.dev host named
// on the Release / Server line (where Glyphtender and Roll Better record it) + /health. null = no room server.
export function roomsHealthUrl(state) {
  const text = state || ''
  const own = trimUrl((text.match(/^[- \t]*\*{0,2}Rooms:\*{0,2}[ \t]*(https?:\/\/[^\s)>,`]+)/m) || [])[1])
  if (own) {
    const base = own.replace(/\/+$/, '')
    return base.endsWith('/health') ? base : `${base}/health`
  }
  for (const line of text.split('\n').filter(l => /^[- \t]*\*{0,2}(Release|Server):/.test(l))) {
    const host = (line.match(/\b((?:[a-z0-9-]+\.)+workers\.dev)\b/i) || [])[1]
    if (host) return `https://${host}/health`
  }
  return null
}

// Ask one address (F82): { status } — the HTTP status, or 'slow' (nothing in `ms`) or a network error code.
// For a room server's /health: 'up' (200, or 404 from a worker that predates /health), 'old' (that 404) or 'down'.
// Cloudflare answers a worker that doesn't exist with its own 404 "error code: 1042" — that one is down.
export async function askAddress(url, ms, { health = false } = {}) {
  let status
  let body = ''
  try {
    const headers = { 'cache-control': 'no-cache', ...(health ? { accept: 'application/json' } : {}) }
    const res = await fetch(url, { redirect: 'follow', headers, signal: AbortSignal.timeout(ms) })
    status = res.status
    if (health && status === 404) body = (await res.text()).slice(0, 2000)
    else await res.body?.cancel()
  } catch (e) {
    status = e.name === 'TimeoutError' || e.name === 'AbortError' ? 'slow' : (e.cause?.code || e.code || 'no answer')
  }
  if (!health) return { status }
  // asked for JSON, Cloudflare says {"title":"Error 1042: Cloudflare Error"…} (curl gets "error code: 1042"; its HTML
  // page, sent for other Accept headers, doesn't name the code at all — checked 2026-10-20)
  const cloudflareError = (body.match(/Error (1\d{3}): Cloudflare|error code:\s*(1\d{3})/i) || []).slice(1).find(Boolean)
  const room = status === 200 ? 'up' : status === 404 && !cloudflareError ? 'old' : status === 'slow' ? 'slow' : 'down'
  return { status: cloudflareError ? `no such server (Cloudflare error ${cloudflareError})` : status, room }
}

// The time limit a command puts on itself with `timeout N` (s / m / h; plain = seconds), in seconds — Infinity when
// nothing caps it. Shared by HC10 (a hand-back's wake-up must end within 20 min) and GE14 (an uncapped background
// wait is refused when it starts), so the two never disagree (Muzzy 2026-12-08, "yes fix it": a wait HC10 didn't
// recognise sent a finished hand-off back, and he read the message twice).
export function timeoutSeconds(command) {
  const capped = String(command ?? '').match(/(?:^|[;&|(\s])timeout\s+(\d+)([smh]?)(?=\s)/)
  if (!capped) return Infinity
  return Number(capped[1]) * ({ m: 60, h: 3600 }[capped[2]] ?? 1)
}

// tuning-ok: Muzzy's cap on a check-in (2026-11-08) — the longest a wake-up may run before Claude looks at the work
export const WAKE_MAX_SECONDS = 20 * 60

// A watch on Muzzy's own live BMUZ session (a game's .bmuz/journal.jsonl): it waits on HIM, not on a helper that can
// hang, so it needs no 20-minute cap. Capped, it woke Claude every 20 min to re-post the same card while he was away
// (Muzzy, 2026-12-08: "it's highly repetitive, and makes it difficult for me to know which bit to look at")
export const watchesMuzzy = command => /\.bmuz[\/\\]journal\.jsonl/.test(String(command ?? ''))
