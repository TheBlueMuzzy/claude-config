// CLAUDE.md CHECKED AGAINST REALITY (framework F239) — every line of ~/.claude/CLAUDE.md and of each project's CLAUDE.md
// (under ~/Documents/dev) that names a file, folder, hook, hook rule or /command that isn't on this machine.
//   node claude-md-check.mjs          plain words: each broken pointer with its file, line number and the line itself
//   node claude-md-check.mjs --json   the same for tools: { files, checked, findings: [{ file, line, kind, pointer, text }] }
// ~ is this machine's home folder (Muzzy on the PC, joebr on the laptop). BMUZ_HOME = another home folder (the tests).
// Reads only; changes nothing; always exit 0 — a report, not a gate. /checkup shows it and proposes a fix per line.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOME = process.env.BMUZ_HOME || homedir()
const CLAUDE = join(HOME, '.claude')
const BMUZ = join(CLAUDE, 'config', 'bmuz')
const DEV = join(HOME, 'Documents', 'dev')

// Folders never searched (for CLAUDE.md files or a bare file name): packages, builds, scratch, Claude's own worktrees
const SKIP = new Set(['node_modules', '.git', '.scratch', '.claude', 'dist', 'Library', 'Temp', 'Logs', 'obj', 'Build', 'Builds'])

// Commands that come with Claude Code itself (no skill folder to find)
const BUILT_IN = new Set(['add-dir', 'agents', 'bug', 'clear', 'code-review', 'compact', 'config', 'context', 'cost', 'doctor',
  'exit', 'export', 'fast', 'feedback', 'fewer-permission-prompts', 'help', 'hooks', 'ide', 'init', 'login', 'logout', 'loop',
  'mcp', 'memory', 'model', 'output-style', 'permissions', 'plugin', 'plugins', 'pr-comments', 'release-notes', 'resume',
  'review', 'rewind', 'sandbox', 'schedule', 'security-review', 'simplify', 'skills', 'status', 'statusline', 'tasks',
  'terminal-setup', 'theme', 'todos', 'update-config', 'upgrade', 'usage', 'vim'])

// Hyphenated plain words that can sit in a mark's brackets next to hook names — "(guard-git refuses … force-push)"
const WORDS = new Set(['force-push', 'read-only', 're-run', 'two-minute', 'one-line', 'built-in', 'follow-up', 'hand-off',
  'sign-in', 'set-up', 'non-technical', 'check-in', 'first-hand', 'per-frame'])

// Words written with a slash that stand for any command — "the /command route", "a /skill"
const NOT_COMMANDS = new Set(['command', 'commands', 'skill', 'skills', 'name', 'verb'])

// File endings that make a backticked word a file name
const EXT = /\.(md|mjs|cjs|js|jsx|ts|tsx|json|sh|ps1|bat|yml|yaml|txt|html|css|py|cs|csv|pdf|png|jpg|svg|toml)$/i

const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }
const list = (p) => { try { return readdirSync(p) } catch { return [] } }

// Every CLAUDE.md: ~/.claude's, then each one under ~/Documents/dev (4 folders deep, a project's .claude/CLAUDE.md too)
export function claudeFiles() {
  const files = []
  if (existsSync(join(CLAUDE, 'CLAUDE.md'))) files.push(join(CLAUDE, 'CLAUDE.md'))
  const walk = (dir, depth) => {
    for (const name of [join('.claude', 'CLAUDE.md'), 'CLAUDE.md']) if (existsSync(join(dir, name))) files.push(join(dir, name))
    if (depth === 0) return
    for (const name of list(dir)) if (!SKIP.has(name) && isDir(join(dir, name))) walk(join(dir, name), depth - 1)
  }
  if (isDir(DEV)) walk(DEV, 4)
  return files
}

// The projects under ~/Documents/dev (dev/framework, dev/games/goops…): a folder with .git, .planning or package.json
function projects() {
  const roots = []
  const isProject = (d) => ['.git', '.planning', 'package.json'].some(n => existsSync(join(d, n)))
  for (const a of list(DEV)) {
    const one = join(DEV, a)
    if (!isDir(one) || SKIP.has(a)) continue
    if (isProject(one)) roots.push(one)
    for (const b of list(one)) if (!SKIP.has(b) && isDir(join(one, b)) && isProject(join(one, b))) roots.push(join(one, b))
  }
  return roots
}

// The /commands on this machine: ~/.claude/skills/<name>, each installed plugin's skills and commands (name and plugin:name)
function commands() {
  const names = new Set(BUILT_IN)
  for (const name of list(join(CLAUDE, 'skills'))) if (existsSync(join(CLAUDE, 'skills', name, 'SKILL.md'))) names.add(name)
  let installed = {}
  try { installed = JSON.parse(readFileSync(join(CLAUDE, 'plugins', 'installed_plugins.json'), 'utf8')).plugins || {} } catch { /* none */ }
  for (const [key, copies] of Object.entries(installed)) {
    const plugin = key.split('@')[0]
    for (const copy of copies || []) {
      if (!copy?.installPath) continue
      for (const s of list(join(copy.installPath, 'skills'))) if (existsSync(join(copy.installPath, 'skills', s, 'SKILL.md'))) { names.add(s); names.add(`${plugin}:${s}`) }
      for (const c of list(join(copy.installPath, 'commands'))) if (c.endsWith('.md')) { names.add(c.slice(0, -3)); names.add(`${plugin}:${c.slice(0, -3)}`) }
    }
  }
  return names
}

// The hooks and scripts on this machine, by file name and by name without its ending (guard-git, session-start.sh)
function hooks() {
  const names = new Set()
  const add = (dir, onlySh = false) => {
    for (const f of list(dir)) {
      if (onlySh && !f.endsWith('.sh')) continue
      names.add(f)
      names.add(f.replace(/\.(mjs|js|sh)$/, ''))
    }
  }
  add(join(BMUZ, 'hooks')); add(join(BMUZ, 'hooks', 'rules')); add(join(BMUZ, 'scripts')); add(join(BMUZ, 'git-hooks'))
  add(join(CLAUDE, 'hooks')); add(BMUZ, true)
  return names
}

// Does hook <hook> have rule <id>? (rules/handoff-check/HC11.idea-landed.mjs)
const ruleExists = (hook, id) => list(join(BMUZ, 'hooks', 'rules', hook)).some(f => f.startsWith(`${id}.`))

// A bare file name anywhere in a project (MainMenuScreen.cs in Assets/Scripts/UI/), 8 folders deep
function foundIn(dir, name, depth = 8) {
  if (existsSync(join(dir, name))) return true
  if (depth === 0) return false
  return list(dir).some(d => !SKIP.has(d) && isDir(join(dir, d)) && foundIn(join(dir, d), name, depth - 1))
}

// Is this backticked word a path? `config/bmuz/HOOKS.md`, `~/x`, `content/`, `DEVKIT.md` yes; `npm`, `Unlit/Transparent`,
// `dev/<milestone>`, `Shader.Find()`, `@types/node`, URLs no
export function looksLikePath(word) {
  const w = tidy(word)
  if (!w || /[<>*{}$%|…()[\]]|\.\.\.|:\/\/|^@|^-|^#/.test(w)) return false
  if (EXT.test(w) || /^\.[\w-]+$/.test(w)) return true
  if (!w.includes('/') && !w.includes('\\')) return false
  if (/^[~./\\]/.test(w) || /^[A-Za-z]:[\\/]/.test(w) || w.endsWith('/')) return true
  return /^[a-z]/.test(w) // a capital first part reads as a name (Unity's `Unlit/Transparent`), not a folder
}

// `Player.cs:129` → Player.cs · `Screen.cs:StartGame()` → Screen.cs · trailing commas and quotes off
function tidy(word) {
  return word.replace(/^["']|["',;]+$/g, '').replace(/^[A-Z_][A-Z0-9_]*=/, '').replace(/:\d+(-\d+)?$/, '').replace(/:[\w.]*\(\)$/, '')
}

// One line → its pointers: [{ kind: 'path' | 'hook' | 'rule' | 'command', pointer, hook?, id? }]
export function pointersIn(line) {
  const found = []
  // 1. backticked: a /command, or each path-looking word (`bash ~/.claude/config/bmuz/checkup.sh` → the path)
  for (const m of line.matchAll(/`([^`]+)`/g)) {
    const before = line.slice(0, m.index).trim().split(/\s+/).pop()?.toLowerCase()
    if (before === 'branch' || before === 'branches') continue // `archive/goops-v1` is a git branch, not a folder
    const span = m[1].trim()
    const command = span.match(/^\/([a-z][a-z0-9-]*(?::[a-z0-9-]+)?)(?=\s|$)/)
    if (command) { found.push({ kind: 'command', pointer: `/${command[1]}` }); continue }
    for (const word of span.split(/\s+/)) if (looksLikePath(word)) found.push({ kind: 'path', pointer: tidy(word) })
  }
  const prose = line.replace(/`[^`]*`/g, ' ')
  // 2. /commands in plain words (not /c/Users, and/or, 3/4, URLs)
  for (const m of prose.matchAll(/(?:^|[\s(,;·])\/([a-z][a-z0-9-]*(?::[a-z0-9-]+)?)(?![\w/\\]|\.\w)/g)) {
    if (!NOT_COMMANDS.has(m[1])) found.push({ kind: 'command', pointer: `/${m[1]}` })
  }
  // 3. paths in plain words: ~/…, C:\…, config/…, references/…, templates/…, dev/…
  for (const m of prose.matchAll(/(?:^|[\s(])(~\/[^\s'"()<>,;]+|[A-Za-z]:\\[^\s'"<>|,;()]+|(?:config|references|templates|dev)\/[\w./-]+)/g)) {
    const p = m[1].replace(/[.:]+$/, '')
    if (p.length > 2 && !/[<>*]/.test(p)) found.push({ kind: 'path', pointer: p })
  }
  // 4. hooks, scripts and rules named in a mark's brackets: ① (guard-git, live-push) · ② (handoff-check HC11: …)
  for (const group of prose.matchAll(/[①②③]\s*\(([^)]*)\)/g)) {
    for (const m of group[1].matchAll(/(?<![\w-])([a-z][a-z0-9]*(?:-[a-z0-9]+)+(?:\.(?:sh|mjs|js))?|[a-z][\w-]*\.(?:sh|mjs|js))(?:\s+([A-Z]{1,4}\d+)\b)?/g)) {
      if (WORDS.has(m[1])) continue
      found.push({ kind: 'hook', pointer: m[1], hook: m[1] })
      if (m[2]) found.push({ kind: 'rule', pointer: `${m[1]} ${m[2]}`, hook: m[1].replace(/\.(mjs|js|sh)$/, ''), id: m[2] })
    }
  }
  const seen = new Set()
  return found.filter(p => !seen.has(p.kind + p.pointer) && seen.add(p.kind + p.pointer))
}

// A path written from ~, a drive or / → the full path on this machine (null for a relative one)
function fullPath(p) {
  const q = p.split('\\').join('/')
  if (q.startsWith('~/')) return join(HOME, q.slice(2))
  if (/^[A-Za-z]:\//.test(q)) return q
  if (q.startsWith('/')) return process.platform === 'win32' ? q.replace(/^\/([a-z])\//i, '$1:/') : q
  return null
}

// Where a path could be: next to the CLAUDE.md (a project's), in a folder named earlier on the same line ("`…\PC-Help\` —
// read `PC-STATUS.md`"), in ~/.claude, ~/.claude/config/bmuz, ~/Documents/dev
function pathExists(p, from, roots, folders) {
  const full = fullPath(p)
  if (full) return existsSync(full)
  const q = p.split('\\').join('/')
  const places = [...folders, CLAUDE, BMUZ, DEV, HOME]
  if (from) places.unshift(from)
  if (places.some(base => existsSync(join(base, q)))) return true
  if (q.startsWith('dev/') && existsSync(join(DEV, q.slice(4)))) return true
  if (from) return !q.includes('/') && foundIn(from, q) // a project's bare file name, anywhere in that project
  // ~/.claude/CLAUDE.md naming a path every game has (`content/`, `version.json`, `STATE.md`, GSD's `phases/`): fine if
  // one project has it, at its top or in its .planning/
  return roots.some(r => existsSync(join(r, q)) || existsSync(join(r, '.planning', q)))
}

// Every CLAUDE.md → { files, checked, findings }
export function check() {
  const files = claudeFiles()
  const known = { commands: commands(), hooks: hooks() }
  const roots = projects()
  const findings = []
  let checked = 0
  for (const file of files) {
    const from = file === join(CLAUDE, 'CLAUDE.md') ? null : dirname(file).replace(/[\\/]\.claude$/, '')
    let fence = false
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((text, i) => {
      if (/^\s*(```|~~~)/.test(text)) { fence = !fence; return }
      if (fence) return // a code block is commands and code, not pointers
      const pointers = pointersIn(text)
      const folders = pointers.map(p => p.kind === 'path' && fullPath(p.pointer)).filter(f => f && isDir(f))
      for (const p of pointers) {
        checked++
        let ok
        if (p.kind === 'command') ok = known.commands.has(p.pointer.slice(1))
        else if (p.kind === 'hook') ok = known.hooks.has(p.hook)
        else if (p.kind === 'rule') ok = !known.hooks.has(p.hook) || ruleExists(p.hook, p.id) // a missing hook is already said
        else ok = pathExists(p.pointer, from, roots, folders)
        if (!ok) findings.push({ file, line: i + 1, kind: p.kind, pointer: p.pointer, text: text.trim() })
      }
    })
  }
  return { files, checked, findings }
}

const shown = (path) => (path.startsWith(HOME) ? `~${path.slice(HOME.length)}` : path).split('\\').join('/')
const WHAT = { path: 'no such file or folder', hook: 'no hook or script by that name', rule: 'that hook has no such rule', command: 'no skill, plugin or built-in command by that name' }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let report = { files: [], checked: 0, findings: [] }
  try { report = check() } catch (e) { if (!process.argv.includes('--json')) console.log(`✗ couldn't finish the check: ${e.message}`) }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else if (!report.files.length) {
    console.log('No CLAUDE.md found (looked in ~/.claude and ~/Documents/dev).')
  } else {
    const n = report.findings.length
    console.log(`CLAUDE.md checked against this machine — ${report.files.length} files, ${report.checked} pointers, ${n ? `${n} point to nothing:` : 'all point to something.'}`)
    for (const file of report.files) {
      const mine = report.findings.filter(f => f.file === file)
      if (!mine.length) continue
      console.log(`\n${shown(file)}`)
      for (const f of mine) console.log(`  line ${f.line} · ${f.kind} ${f.pointer} — ${WHAT[f.kind]}\n      ${f.text.length > 160 ? `${f.text.slice(0, 159)}…` : f.text}`)
    }
  }
  process.exit(0)
}
