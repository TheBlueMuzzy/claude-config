import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { rootOf } from './_shared.mjs'
const fwd = p => String(p).split(String.fromCharCode(92)).join('/')

// Muzzy, 2026-12-06: every project gets an all-rights-reserved LICENSE when its git is created — "This is not a
// suggestion, or a rule, it's a LAW now, and should be part of whatever process ensures it is never skipped."
const TEMPLATE = join(homedir(), '.claude', 'config', 'bmuz', 'templates', 'LICENSE')
const DEV = fwd(join(homedir(), 'Documents', 'dev')).toLowerCase()

export default {
  id: 'GG17',
  name: 'commit.licence',
  what: 'Refuses a commit in a project under ~/Documents/dev whose root has no LICENSE file (the all-rights-reserved template)',
  why: 'Muzzy\'s law (2026-12-06): every project is public and must say plainly who owns it and that nobody may reuse or change it',
  on: true,
  mode: 'block',
  tests: 'guard-git',
  check({ commit }, { deny }) {
    if (!commit) return
    const root = rootOf(commit)
    if (!root) return
    const r = fwd(root).toLowerCase()
    if (!r.startsWith(DEV + '/') || r.includes('/.scratch/') || r.includes('/collabs/') || r.endsWith('/apps/mi-slides') /* Muzzy 2026-12-06: may be work-owned, stays without */ || r.includes('/node_modules/')) return
    if (['LICENSE', 'LICENSE.md', 'LICENSE.txt'].some(f => existsSync(join(root, f)))) return
    deny(`Blocked: this project has no LICENSE (Muzzy's law, 2026-12-06: every project gets one when its git is created). Copy ${fwd(TEMPLATE)} to the project root as LICENSE, fill in <YEAR> (the first commit's year) and <PROJECT>, add a line to README.md ("© <year> MuzzyMade. All rights reserved — see LICENSE."), commit it with the rest.`)
  },
}
