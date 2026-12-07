import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { NEVER_COMMIT, SECRET_SCAN_SKIP, secretIn } from '../../lib.mjs'
import { rootOf } from './_shared.mjs'

// A key pasted into a code file is as bad as a committed .env (security pass 2026-12-07): read what each file holds.
// Reads the file as it is on disk (what `git add` is about to take); skips test files (fake keys on purpose),
// media, and anything over 1 MB.
function keyInside(root, file) {
  if (SECRET_SCAN_SKIP.test(file)) return null
  try {
    const at = join(root, file)
    if (statSync(at).size > 1_000_000) return null
    return secretIn(readFileSync(at, 'utf8'))
  } catch { return null } // deleted / moved / unreadable — nothing to scan
}

export default {
  id: 'GG6',
  name: 'commit.no-secrets',
  what: 'Refuses a commit holding a `.env` (any case; not *.example / .sample / .template), a key (*.pem, *.key, id_rsa / id_ed25519 / id_ecdsa / id_dsa), credentials.json, .credentials.json, client_secret*.json, secrets.json, .dev.vars or .playwright-mcp/ — also when added on the same line. The same list /save refuses (lib NEVER_COMMIT). Also reads inside each committed file for a key with a known shape (AWS, GitHub, Stripe, Google, Anthropic/OpenAI, Slack, webhook secrets, private-key blocks — lib SECRET_PATTERNS); test files are skipped',
  why: 'Once pushed, a secret is on GitHub for good (F78); a key typed into code is the same leak (security pass 2026-12-07)',
  on: true,
  rare: true, // a guard for something that should almost never happen: silence means it works (F187 removal pass)
  mode: 'block',
  tests: 'guard-git-safety',
  check({ commit }, { deny }) {
    if (!commit) return
    const root = rootOf(commit)
    if (!root) return
    const files = commit.files(root)
    const bad = files.filter(f => NEVER_COMMIT.test(f))
    if (bad.length) {
      deny(`Blocked: this commit would include ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ', …' : ''} — secrets (passwords, keys) or Playwright's leftover screenshots must never go into git: once pushed, they're on GitHub for good. Add ${bad.length > 1 ? 'them' : 'it'} to .gitignore (or delete .playwright-mcp/), \`git reset -q -- <file>\` if already staged, then commit again.`)
      return
    }
    for (const f of files) {
      const what = keyInside(root, f)
      if (!what) continue
      deny(`Blocked: ${f} holds what looks like ${what} — once pushed, it's on GitHub for good. Move the key out of the code (a Worker secret / .dev.vars / .env, read on the server), \`git reset -q -- ${f}\` if already staged, then commit again. If the key was ever real and already left this machine, replace it at the provider: deleting it isn't enough.`)
      return
    }
  },
}
