import { existsSync, readdirSync } from 'node:fs'
import { dirname, basename } from 'node:path'
import { NEVER_COMMIT, commands, toDir } from '../../lib.mjs'
import { commandName, innerScript } from './_shell.mjs'

// Commands that show a file's text (or copy it somewhere it can be shown) — bash and PowerShell spellings.
const READERS = new Set([
  'cat', 'type', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'sed', 'awk', 'strings', 'xxd', 'od', 'base64',
  'cut', 'sort', 'uniq', 'tac', 'rev', 'diff', 'comm', 'paste', 'column', 'fold', 'hexdump', 'iconv', // F238 headless try: "list just the names" (cut -d= -f1)
  'get-content', 'gc', 'import-csv',
  'source', '.', // loads it into the shell — the next `echo $KEY` shows it (review 2026-12-01)
])
// searches: the first plain word is what to look for (`grep -rn ".env" src` searches FOR the word), the rest are files
// (jq / yq the same: the first plain word is the filter — `jq .env package.json` reads package.json)
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string', 'sls', 'jq', 'yq'])
// what a glob is tested against when its folder doesn't exist (yet)
const SECRET_NAMES = ['.env', '.env.local', '.env.production', '.env.development', 'server.pem', 'server.key', 'credentials.json', '.credentials.json', 'client_secret.json', 'secrets.json', '.dev.vars', 'id_rsa', 'id_ed25519']
const COPIERS = new Set(['cp', 'copy', 'copy-item', 'cpi'])

// The NEVER_COMMIT list (lib.mjs) without Playwright's leftovers — screenshots aren't secrets. Any path spelling.
export function isSecret(path) {
  const p = String(path).replace(/\\/g, '/').replace(/\/+$/, '')
  return NEVER_COMMIT.test(p) && !/(^|\/)\.playwright-mcp(\/|$)/.test(p)
}

export default {
  id: 'GE12',
  name: 'secrets.no-read',
  what: 'Refuses reading a secrets file — `.env` (any case; not *.example / .sample / .template), keys (*.pem, *.key, id_rsa / id_ed25519 / id_ecdsa / id_dsa), credentials.json, .credentials.json, client_secret*.json, secrets.json, .dev.vars — with the Read tool or the shell (cat, head, tail, less, cut, sort, diff, grep / rg, jq, source / `.`, type, Get-Content, Select-String, cp / Copy-Item of it, `< file`, a glob like `.env*` that reaches one, the same inside `bash -c`, a node -e / python script opening it). The same list GG6 keeps out of commits (lib NEVER_COMMIT)',
  why: 'A secret Claude reads is in the conversation for good — sent to the model and kept in the session log. The git guard kept secrets out of commits but reading them stayed open (F238, from the Berlin summit playbook: "persuasive language is no substitute for control"). Muzzy can always open the file himself. A hook catches the common spellings; it is not a sandbox (`$(cat .env)`, git show HEAD:.env, [IO.File], find -exec cat, grep -r over a folder pass — the Read deny rules in settings back it up)',
  on: true,
  rare: true, // a guard: silent because it rarely needs to fire (F187 removal pass skips it)
  mode: 'block',
  tests: 'guard-edits-safety',
  // the Read tool's file ({ path }), or a shell line ({ command, cwd })
  check({ path, command, cwd, scripts = [] }, { deny }) {
    if (path) {
      if (isSecret(path)) refuse(path, deny)
      return
    }
    // node -e / python -c / a python or node heredoc that opens one for reading
    for (const s of scripts) for (const f of scriptReads(s)) if (isSecret(f)) refuse(toDir(f, cwd && toDir(cwd)), deny)
    scan(command, cwd && toDir(cwd), deny, 0)
  },
}

function scan(command, start, deny, depth) {
    for (const { dir, words } of commands(command, start)) {
      const inner = depth < 3 && innerScript(words) // bash -c 'cat .env' (review 2026-12-01)
      if (inner) { scan(inner.script, dir, deny, depth + 1); continue }
      const first = commandName(words[0]) // /usr/bin/cat → cat
      const args = words.slice(1)
      let files = []
      if (SEARCHERS.has(first)) files = searchFiles(first, args)
      else if (READERS.has(first)) files = args.filter(a => !a.startsWith('-'))
      else if (COPIERS.has(first)) files = copySources(args)
      // `< .env` / `<.env` feeds the file to any command
      words.forEach((w, i) => {
        if (w === '<' && words[i + 1]) files.push(words[i + 1])
        else if (/^<[^<]/.test(w)) files.push(w.slice(1))
      })
      for (const f of files) {
        const hit = secretIn(f, dir)
        if (hit) refuse(hit, deny)
      }
    }
}

// The secret file an argument names — itself, or one a glob (.env*, .en?) would match there — else ''.
function secretIn(arg, dir) {
  if (isSecret(arg)) return toDir(arg, dir)
  const path = arg.replace(/\\/g, '/')
  const name = basename(path)
  if (!/[*?[]/.test(name)) return ''
  const glob = (brackets) => name.replace(brackets ? /[.+^${}()|]/g : /[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  // an unclosed [ is a literal in the shell (and an invalid regex here: a sed pattern crashed this, 2026-12-01)
  let re
  try { re = new RegExp('^' + glob(true) + '$', 'i') } catch { re = new RegExp('^' + glob(false) + '$', 'i') }
  const folder = toDir(dirname(path), dir || '.')
  let names = SECRET_NAMES
  try { if (existsSync(folder)) names = readdirSync(folder) } catch {}
  const found = names.find(n => re.test(n) && isSecret(n))
  return found ? `${toDir(found, folder)} (through \`${arg}\`)` : ''
}

// Literal paths a script reads: readFileSync('…') / readFile('…') / Path('…').read_text() / open('…') not for writing
function scriptReads(s) {
  const out = []
  for (const m of s.matchAll(/\b(?:readFileSync|readFile|createReadStream)\(\s*(['"`])([^'"`]+)\1/g)) out.push(m[2])
  for (const m of s.matchAll(/\bPath\(\s*r?(['"])([^'"]+)\1\s*\)\s*\.\s*read_(?:text|bytes)/g)) out.push(m[2])
  for (const m of s.matchAll(/\bopen\(\s*r?(['"])([^'"]+)\1\s*(?:,\s*(?:mode\s*=\s*)?(['"])([^'"]*)\3)?/g)) if (!/[wax]/.test(m[4] || '')) out.push(m[2])
  return out
}

// grep KEY .env / rg -e KEY .env / findstr /i KEY .env / Select-String -Path .env -Pattern KEY / sls KEY .env
function searchFiles(first, args) {
  const files = []
  const plain = []
  let patternGiven = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (/^-(e|-regexp|pattern)$/i.test(a)) { patternGiven = true; i++; continue } // the pattern, named
    if (/^-(path|literalpath)$/i.test(a)) { if (args[i + 1]) files.push(args[++i]); continue }
    if (/^-(f|-file)$/i.test(a)) { if (args[i + 1]) files.push(args[++i]); patternGiven = true; continue } // patterns from a file
    if (/^-([ABCm]|-max-count|-context|-after-context|-before-context|encoding)$/i.test(a)) { i++; continue } // a number / name
    if (a.startsWith('-') || (first === 'findstr' && a.startsWith('/'))) continue
    plain.push(a)
  }
  return [...files, ...(patternGiven ? plain : plain.slice(1))]
}

// cp a b c dest / Copy-Item -Path a -Destination dest: everything but the destination
function copySources(args) {
  const out = []
  let destGiven = false
  for (let i = 0; i < args.length; i++) {
    if (/^-dest(ination)?$/i.test(args[i])) { destGiven = true; i++; continue }
    if (!args[i].startsWith('-')) out.push(args[i])
  }
  return destGiven ? out : out.slice(0, -1)
}

function refuse(file, deny) {
  deny(`Blocked: this reads ${file} — a secrets file (passwords, API keys, tokens). Whatever Claude reads goes into the conversation for good: it's sent to the model and kept in the session log on this machine, so secrets stay unread. If you need to know something about it (is a key set? which names are in it?), ask Muzzy — he can open it himself in his editor and tell you what you need (not with \`! <command>\`: its output lands in the conversation too). The .env.example / .sample / .template files are fine to read, and so is checking the file exists (\`ls\`, \`test -f\`).`)
}
