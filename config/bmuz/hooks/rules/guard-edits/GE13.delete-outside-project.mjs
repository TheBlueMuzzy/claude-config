import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { commands, toDir, git } from '../../lib.mjs'
import { commandName, innerScript } from './_shell.mjs'

// PowerShell's names for Remove-Item (rm / rd / rmdir there are Remove-Item too)
const PS_REMOVERS = new Set(['remove-item', 'ri', 'rm', 'del', 'erase', 'rd', 'rmdir'])
// PowerShell parameters whose next word is a value, not a path to delete
const PS_VALUE_PARAMS = /^-(exclude|include|filter|erroraction|ea|credential|stream)$/i
// npx rimraf / bunx rimraf / pnpm dlx rimraf → rimraf
const RUNNERS = new Set(['npx', 'pnpx', 'bunx'])
const PIPED = Symbol('piped')

export default {
  id: 'GE13',
  name: 'delete.outside-project',
  what: 'Refuses a recursive delete (rm -r / -rf / -fr / -R / --recursive, rimraf, Remove-Item -Recurse and its ri / rm / del / rd aliases, rmdir /s, rd /s — also inside `bash -c` / `pwsh -c` / `cmd /c`) of a folder outside every git project (the one the command runs in, the session\'s, or the one the target is in) and outside the throwaway folders (~/Documents/dev/.scratch/<x>, the session scratchpad, /tmp/<x>) — and of a project folder itself, the home folder, a drive root, a path it can\'t tell ($VAR) or one piped in. Deletes inside a project (node_modules, dist, a helper\'s worktree…) pass',
  why: 'A recursive delete can\'t be undone — no git, no recycle bin — and one wrong `..` or empty variable reaches far past the folder meant. The git guard covered reset --hard and force-push, not this (F238, from the Berlin summit playbook: "persuasive language is no substitute for control"). A hook catches the common spellings; it is not a sandbox (a node / python script, [IO.Directory], find -delete, xargs rm pass)',
  on: true,
  rare: true, // a guard: silent because it rarely needs to fire (F187 removal pass skips it)
  mode: 'block',
  tests: 'guard-edits-safety',
  check({ tool, command, cwd: start }, { deny }) {
    const cwd = start ? toDir(start) : process.cwd() // a Git Bash /c/Users/… spelling → C:/Users/…
    scan(command, tool, cwd, cwd, deny, 0)
  },
}

function scan(command, tool, start, session, deny, depth) {
  for (const { dir: at, words } of commands(command, start)) {
    const dir = at ? toDir(at) : start
    const inner = depth < 3 && innerScript(words) // bash -c "…" / pwsh -c … / cmd /c …
    if (inner) { scan(inner.script, inner.tool, dir, session, deny, depth + 1); continue }
    const targets = recursiveTargets(words, tool)
    if (!targets) continue
    if (targets === PIPED) deny(`Blocked: this pipes a list of folders into a recursive Remove-Item, so there's no telling what it deletes before it runs — and it can't be undone. Name each folder to delete instead (\`Remove-Item -Recurse -Force <project>\\dist\`), so each one can be checked. ${ASK}`)
    const roots = projectRoots([dir, session])
    for (const target of targets) {
      const problem = judge(target, dir, roots)
      if (problem) deny(problem)
    }
  }
}

// The paths a recursive delete would remove, PIPED when they come down a pipe, or null when it isn't one.
function recursiveTargets(words, tool) {
  let w = words
  if (RUNNERS.has(commandName(w[0]))) w = w.slice(1).filter(a => !a.startsWith('-'))
  else if (['pnpm', 'yarn'].includes(commandName(w[0])) && w[1] === 'dlx') w = w.slice(2).filter(a => !a.startsWith('-'))
  if (!w.length) return null
  const first = commandName(w[0])
  const rest = w.slice(1)
  const cmdSwitch = a => /^\/{1,2}[a-z]$/i.test(a) // rmdir /s /q
  if (first === 'rimraf') return rest.filter(a => !a.startsWith('-'))
  // cmd's rmdir /s, rd /s (from PowerShell, cmd /c, or Git Bash's `cmd //c rmdir //s`)
  if ((first === 'rmdir' || first === 'rd') && rest.some(a => /^\/{1,2}s$/i.test(a))) return rest.filter(a => !cmdSwitch(a))
  if (tool === 'PowerShell' && PS_REMOVERS.has(first)) {
    if (!rest.some(a => /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/i.test(a))) return null
    const out = []
    for (let i = 0; i < rest.length; i++) {
      if (PS_VALUE_PARAMS.test(rest[i])) { i++; continue }
      if (!rest[i].startsWith('-')) out.push(...rest[i].split(',')) // `dist,..` / `dist, ..` is a list (review)
    }
    const paths = out.map(p => p.trim()).filter(Boolean)
    return paths.length ? paths : PIPED // no path given → it comes down a pipe
  }
  if (first === 'rm') { // bash
    const recursive = rest.some(a => a === '--recursive' || (/^-[a-zA-Z]+$/.test(a) && /[rR]/.test(a)))
    return recursive ? rest.filter(a => !a.startsWith('-')) : null
  }
  return null
}

const key = p => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
const home = () => key(process.env.BMUZ_HOME || homedir())
const isDriveRoot = k => k === '' || /^[a-z]:$/.test(k)
const WILD = /^[*.?]*[*?][*.?]*$/ // a path part made only of wildcards: *, .*, *.*

// The git root holding a path — looked up from the nearest folder that exists, so a path not made yet still counts.
// Never the home folder or a drive.
function rootOf(path) {
  let d = path
  while (d && !existsSync(d) && dirname(d) !== d) d = dirname(d)
  const top = d && git(d, 'rev-parse', '--show-toplevel')
  if (!top) return null
  const k = key(top)
  return k === home() || isDriveRoot(k) ? null : k
}

// The git roots of the folder the command runs in and the session's folder.
function projectRoots(dirs) {
  return [...new Set(dirs.map(d => d && rootOf(d)).filter(Boolean))]
}

const ASK = 'If it really has to go, ask Muzzy — he can delete it himself (or run it with `! <command>`).'

function judge(target, dir, roots) {
  const spelled = toDir(target.replace(/^\/([a-zA-Z])$/, '$1:/'), dir) // Git Bash /c = the C: drive
  if (/[$%`]/.test(spelled)) {
    return `Blocked: this recursive delete's target \`${target}\` holds a variable, so there's no telling where it points — an empty or wrong variable can delete far more than meant, and it can't be undone. Spell the full path out (e.g. \`rm -rf "C:/Users/…/game/dist"\`) so it can be checked. ${ASK}`
  }
  // `dist/*` deletes what's in dist; `*` in the project root deletes the project
  let path = spelled.replace(/\\/g, '/')
  while (/\/[^/]*$/.test(path) && WILD.test(path.split('/').pop())) path = path.replace(/\/[^/]*$/, '') || '/'
  if (WILD.test(path)) path = dir
  const k = key(path)
  // /tmp/<name> only — not /tmp itself, /tmp/*, /tmp/. or a .. climbing out (review 2026-12-01)
  const raw = target.replace(/\\/g, '/')
  // (not /tmp/claude itself either: in Git Bash that's Claude Code's own temp folder — every session's scratchpad)
  if (/^\/tmp\/[^/]+/.test(raw) && !/^\/tmp\/claude\/?$/i.test(raw) && !raw.split('/').some(part => part === '.' || part === '..' || WILD.test(part))) return ''
  if (/\/\.scratch\/[^/]+/.test(k) || /\/scratchpad\/[^/]+/.test(k)) return ''
  if (k === home() || isDriveRoot(k)) {
    return `Blocked: this deletes ${resolve(path)} — ${isDriveRoot(k) ? `the whole ${(k || 'c:').toUpperCase()} drive` : 'the whole home folder'} — with everything in it. It can't be undone. ${ASK}`
  }
  // the projects the command and the session are in, the one the target is in (review 2026-12-01: an absolute path
  // into a game from ~/Documents/dev was refused), and — when the target IS a repo (a helper's worktree, a nested
  // repo) — the one around it
  const own = rootOf(path)
  const around = own === k ? rootOf(dirname(path)) : null
  const all = [...new Set([...roots, own, around].filter(Boolean))]
  if (all.some(root => k.startsWith(root + '/'))) return ''
  if (all.includes(k)) return `Blocked: this deletes the whole project folder (${resolve(path)}) — every file, its git history and anything not pushed yet. It can't be undone. Delete what's inside instead (node_modules, dist…), by name. ${ASK}`
  const where = roots.length ? `the project this runs in (${roots.map(r => resolve(r)).join(', ')})` : 'any project (this folder isn\'t in a git repo)'
  return `Blocked: this deletes ${resolve(path)} and everything in it, which is outside the project — outside ${where}, and not in any other git project either. A recursive delete can't be undone: no git, no recycle bin. Recursive deletes are fine inside a project (node_modules, dist and the like) and in throwaway folders (~/Documents/dev/.scratch/<project>-<what>/, the session scratchpad). ${ASK}`
}
