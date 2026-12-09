// Proves every BMUZ hook blocks what it should and lets the normal case through (F68).
// Run: node ~/.claude/config/bmuz/hooks/test-hooks.mjs   (a few seconds; makes throwaway repos in the temp folder)
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, mkdirSync, rmSync, symlinkSync, cpSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HOOKS = dirname(fileURLToPath(import.meta.url))
let failed = 0
let passed = 0
// Stop hooks count their send-backs per session (lib.stopVerdict) — in a throwaway folder, never the real ~/.claude/ctx
const CTX = mkdtempSync(join(tmpdir(), 'bmuz-hooks-ctx-'))
process.env.BMUZ_CTX_DIR = CTX
// Every answer a hook gives is logged (lib.say, F181) — to a throwaway file here, never the real ~/.claude/logs
process.env.BMUZ_FIRE_LOG = join(CTX, 'fire-log.jsonl')

// Send a tool call to a hook; returns 'deny' | 'block' | 'allow' plus the message.
export function runHook(script, input) {
  const out = spawnSync('node', [join(HOOKS, script)], { input: JSON.stringify(input), encoding: 'utf8', timeout: 600_000 })
  const text = (out.stdout || '').trim()
  if (!text) return { result: 'allow', message: out.stderr || '' }
  const json = JSON.parse(text)
  if (json.hookSpecificOutput?.permissionDecision === 'deny') return { result: 'deny', message: json.hookSpecificOutput.permissionDecisionReason }
  if (json.hookSpecificOutput?.permissionDecision === 'ask') return { result: 'ask', message: json.hookSpecificOutput.permissionDecisionReason }
  if (json.decision === 'block') return { result: 'block', message: json.reason }
  return { result: 'allow', message: text }
}

export function expect(name, got, want) {
  if (got.result === want) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name} — wanted ${want}, got ${got.result}: ${got.message.slice(0, 300)}`) }
}

export function sh(dir, ...args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

// A repo with main, a merged branch, an unmerged branch, and a fake "origin" holding the same.
export function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'bmuz-hooks-'))
  const origin = join(root, 'origin.git')
  const repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['clone', '-q', origin, repo], { stdio: 'ignore' })
  sh(repo, 'config', 'user.email', 'test@example.com')
  sh(repo, 'config', 'user.name', 'test')
  sh(repo, 'checkout', '-q', '-b', 'main')
  writeFileSync(join(repo, 'a.txt'), 'a\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'one')
  sh(repo, 'checkout', '-q', '-b', 'dev/done'); writeFileSync(join(repo, 'b.txt'), 'b\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'done work')
  sh(repo, 'checkout', '-q', 'main'); sh(repo, 'merge', '-q', '--ff-only', 'dev/done')
  sh(repo, 'checkout', '-q', '-b', 'dev/open'); writeFileSync(join(repo, 'c.txt'), 'c\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'open work')
  sh(repo, 'checkout', '-q', 'main')
  sh(repo, 'push', '-q', 'origin', 'main', 'dev/done', 'dev/open')
  sh(repo, 'remote', 'set-head', 'origin', 'main')
  return { root, repo }
}

const bash = (cwd, command) => ({ cwd, tool_name: 'Bash', tool_input: { command } })
const pwsh = (cwd, command) => ({ cwd, tool_name: 'PowerShell', tool_input: { command } })

function testGuardGit() {
  console.log('guard-git — never-rules')
  const { root, repo } = makeRepo()
  const g = cmd => runHook('guard-git.mjs', bash(repo, cmd))
  expect('reset --hard blocked', g('git reset --hard HEAD~1'), 'deny')
  expect('reset --hard after cd blocked', g(`cd "${repo}" && git reset --hard`), 'deny')
  expect('reset --hard via -C blocked (PowerShell)', runHook('guard-git.mjs', pwsh('C:\\', `git -C "${repo}" reset --hard`)), 'deny')
  expect('plain reset allowed', g('git reset HEAD a.txt'), 'allow')
  expect('push --force blocked', g('git push --force origin main'), 'deny')
  expect('push -f blocked', g('git push -f'), 'deny')
  expect('push -uf blocked', g('git push -uf origin main'), 'deny')
  expect('push --force-with-lease blocked', g('git push --force-with-lease'), 'deny')
  expect('push +main blocked', g('git push origin +main'), 'deny')
  expect('normal push allowed', g('git push origin main'), 'allow')
  expect('push --follow-tags allowed', g('git push --follow-tags'), 'allow')
  expect('branch -D merged allowed', g('git branch -D dev/done'), 'allow')
  expect('branch -D unmerged blocked', g('git branch -D dev/open'), 'deny')
  expect('branch -d -f unmerged blocked', g('git branch -d -f dev/open'), 'deny')
  expect('branch -d allowed (git guards it)', g('git branch -d dev/open'), 'allow')
  expect('remote delete merged allowed', g('git push origin --delete dev/done'), 'allow')
  expect('remote delete unmerged blocked', g('git push origin --delete dev/open'), 'deny')
  expect('remote :branch unmerged blocked', g('git push origin :dev/open'), 'deny')
  expect('remote delete unknown blocked', g('git push origin --delete nope'), 'deny')
  // F185 (audit 2026-11: GG3's 2 false alarms + 2 "origin/2>" ones)
  expect('F185: remote delete of a merged branch with 2>&1 | tail → allowed (2> is not a branch)', g('git push -q origin --delete dev/done 2>&1 | tail -1'), 'allow')
  expect('F185: …an unmerged one with 2>&1 → still blocked', g('git push -q origin --delete dev/open 2>&1 | tail -1'), 'deny')
  expect('F185: branch -D merged > /dev/null → allowed', g('git branch -D dev/done > /dev/null'), 'allow')
  expect('F185: remote delete of origin/$b in a loop → allowed (a variable is not a branch name)', g('for b in x y; do git merge-base --is-ancestor origin/$b main && git push -q origin --delete $b; done'), 'allow')
  expect('F185: branch -D $b → blocked, points to -d', g('for b in x; do git branch -D $b; done'), 'deny')
  expect('F185: a force-push inside a loop / if (after do / then) → blocked (was hidden behind the keyword)', g('if true; then git push -f; fi'), 'deny')
  expect('words in a commit message are fine', g('git commit -m "never use reset --hard"'), 'allow')
  expect('not git at all', g('echo git reset --hard'), 'allow')
  // from the review (2026-10-18)
  expect('heredoc commit message mentioning force-push → allowed', g("git commit -F - <<'EOF'\nF68: guard\ngit push --force now blocked\nEOF"), 'allow')
  expect('$(cat <<EOF) message → allowed', g(`git commit -m "$(cat <<'EOF'\nF68: guard\n\ngit reset --hard is refused\nEOF\n)"`), 'allow')
  expect('heredoc message, then a real force-push → blocked', g("git commit -F - <<'EOF'\nmsg\nEOF\ngit push -f"), 'deny')
  expect("PowerShell here-string with an apostrophe → allowed", runHook('guard-git.mjs', pwsh(repo, "git commit -m @'\nF68: don't allow\ngit push -f blocked\n'@")), 'allow')
  expect('escaped quote inside a message → allowed', g('git commit -m "it\\"s; git reset --hard"'), 'allow')
  expect('(cd x && git push --force) → blocked', g(`(cd "${repo}" && git push --force)`), 'deny')
  expect('PowerShell & git reset --hard → blocked', runHook('guard-git.mjs', pwsh(repo, '& git reset --hard')), 'deny')
  expect('sudo/command prefix → blocked', g('command git push -f'), 'deny')
  expect('branch -Df unmerged → blocked', g('git branch -Df dev/open'), 'deny')
  expect('push -u origin dev/x → allowed', g('git push -u origin dev/x'), 'allow')
  // feature work never lands on main outside /deliver (F67)
  writeFileSync(join(repo, 'game.ts'), 'export {}\n')
  expect('`git add -A && git commit -m "F08: …"` with code on main → blocked', g('git add -A && git commit -m "F08: hover"'), 'deny')
  expect('…heredoc message too', g(`git add -A && git commit -m "$(cat <<'EOF'\nF08: hover\n\nmore\nEOF\n)"`), 'deny')
  expect('a tiny fix (no F08: prefix) on main → allowed', g('git add -A && git commit -m "fix typo"'), 'allow')
  expect('file made, added and committed on ONE line (it does not exist yet) → blocked (found in a real try)',
    g("mkdir -p src && printf 'export const speed = 2\\n' > src/speed.ts && git add src/speed.ts && git commit -m \"F08: speed\n\nCo-Authored-By: x\""), 'deny')
  expect('same commit on a work branch → allowed', g('git checkout dev/open && git add -A && git commit -m "F08: hover"'), 'allow')
  rmSync(join(repo, 'game.ts'))
  mkdirSync(join(repo, '.planning')); writeFileSync(join(repo, '.planning', 'SPRINT.md'), 'x\n')
  expect('"F08: …" plan-only commit on main → allowed', g('git add -A && git commit -m "F08: tick task"'), 'allow')
  expect('`git add .planning && git commit -m "F08: …"` → allowed (the folder itself, found in use)', g('git add .planning && git commit -m "F08: tick task"'), 'allow')
  writeFileSync(join(repo, 'version.json'), '{"version":"0.1.0","build":3}\n')
  expect('F80: a "F08: …" save on main (plan files + version.json build bump) → allowed (found by the first real save)', g('git add -A && git commit -m "F08: built, waiting for approval"'), 'allow')
  rmSync(join(repo, 'version.json'))
  expect('merging a work branch into main → blocked', g('git merge dev/open'), 'deny')
  expect('merging origin/main into main (catching up) → allowed', g('git merge --ff-only origin/main'), 'allow')
  expect('git merge --abort → allowed', g('git merge --abort'), 'allow')
  expect('merging main into a work branch → allowed', g('git checkout dev/open && git merge main'), 'allow')
  expect('PowerShell here-string "F08:" commit, plan files only → allowed', runHook('guard-git.mjs', pwsh(repo, "git add -A; git commit -m @'\r\nF08: thing\r\n'@")), 'allow')
  writeFileSync(join(repo, 'game2.ts'), 'export {}\n')
  expect('…with code in it → blocked', runHook('guard-git.mjs', pwsh(repo, "git add -A; git commit -m @'\r\nF08: thing\r\n'@")), 'deny')
  expect('`git checkout -b hotfix main && git commit "F08:"` → on hotfix, allowed', g('git checkout -b hotfix main && git add -A && git commit -m "F08: x"'), 'allow')
  rmSync(join(repo, 'game2.ts'))
  const mention = join(root, 'mention.jsonl')
  writeFileSync(mention, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'guard-git looks for <command-name>/deliver</command-name>' }] } }) + '\n')
  expect('a file that only MENTIONS /deliver doesn\'t unlock merges', runHook('guard-git.mjs', { ...bash(repo, 'git merge dev/open'), transcript_path: mention }), 'deny')
  const log = join(root, 'session.jsonl')
  writeFileSync(log, JSON.stringify({ type: 'user', message: { content: '<command-name>/deliver</command-name>' } }) + '\n')
  expect('merge during /deliver → allowed', runHook('guard-git.mjs', { ...bash(repo, 'git merge --no-ff dev/open -m "Release"'), transcript_path: log }), 'allow')
  // F80: the scripts that change main inside their own process count as a merge into main
  expect('F80: node merge.mjs outside /deliver → blocked', runHook('guard-git.mjs', { ...bash(repo, 'node ~/.claude/config/bmuz/scripts/merge.mjs dev/open'), transcript_path: mention }), 'deny')
  expect('F80: node rollback.mjs outside /deliver → blocked (PowerShell)', runHook('guard-git.mjs', { ...pwsh(repo, 'node "$env:USERPROFILE/.claude/config/bmuz/scripts/rollback.mjs" v0.9.2 "crash"'), transcript_path: mention }), 'deny')
  expect('…merge.mjs during /deliver → allowed', runHook('guard-git.mjs', { ...bash(repo, 'node ~/.claude/config/bmuz/scripts/merge.mjs dev/open'), transcript_path: log }), 'allow')
  const relLog = join(root, 'session-release.jsonl')
  writeFileSync(relLog, JSON.stringify({ type: 'user', message: { content: '<command-name>/release</command-name>' } }) + '\n')
  expect('F226: rollback.mjs during /release → allowed', runHook('guard-git.mjs', { ...bash(repo, 'node ~/.claude/config/bmuz/scripts/rollback.mjs v1.0.0 "crash"'), transcript_path: relLog }), 'allow')
  const relSkill = join(root, 'session-release-skill.jsonl')
  writeFileSync(relSkill, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'release' } }] } }) + '\n')
  expect('F226: …and when Claude called the release skill → allowed', runHook('guard-git.mjs', { ...bash(repo, 'node ~/.claude/config/bmuz/scripts/merge.mjs dev/open'), transcript_path: relSkill }), 'allow')
  expect('…other scripts (save.mjs) → allowed', runHook('guard-git.mjs', { ...bash(repo, 'node ~/.claude/config/bmuz/scripts/save.mjs "x"'), transcript_path: mention }), 'allow')
  expect('review: a game\'s own tools/merge.mjs → allowed', runHook('guard-git.mjs', { ...bash(repo, 'node tools/merge.mjs sprites'), transcript_path: mention }), 'allow')
  expect('review: node --check on BMUZ\'s merge.mjs (a syntax check) → allowed', runHook('guard-git.mjs', { ...bash(repo, 'node --check ~/.claude/config/bmuz/scripts/merge.mjs'), transcript_path: mention }), 'allow')
  expect('"F08: done" in a repo without .planning/STATE.md → allowed (not a BMUZ project)', g('git commit -m "F08: done"'), 'allow')
  rmSync(root, { recursive: true, force: true })

  // F72: a feature's "done" commit leaves STATE.md telling the truth
  const bmuz = makeRepo()
  const d = cmd => runHook('guard-git.mjs', bash(bmuz.repo, cmd))
  sh(bmuz.repo, 'checkout', '-q', 'dev/open')
  mkdirSync(join(bmuz.repo, '.planning')); writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F09 next\n')
  // F87: every feature below has its "Checked:" record, so these tests see only the rule they're about
  writeFileSync(join(bmuz.repo, '.planning', 'SPRINT.md'), ['F09', 'F11', 'F12', 'F99'].map(id => `## ${id} 🎮 x\nCheck: a test\nChecked: test green\n`).join(''))
  sh(bmuz.repo, 'add', '.'); sh(bmuz.repo, 'commit', '-q', '-m', 'STATE: start')
  writeFileSync(join(bmuz.repo, 'notes.md'), 'one\n'); sh(bmuz.repo, 'add', '.'); sh(bmuz.repo, 'commit', '-q', '-m', 'F09: first task')
  writeFileSync(join(bmuz.repo, 'notes.md'), 'two\n')
  expect('"F09: done" with STATE untouched since F09 started → blocked', d('git commit -am "F09: done"'), 'deny')
  expect('…a PowerShell here-string message too', runHook('guard-git.mjs', pwsh(bmuz.repo, "git commit -am @'\r\nF09: done — Muzzy approved\r\n'@")), 'deny')
  expect('"F09: tick task 2" (not done) → allowed', d('git commit -am "F09: tick task 2"'), 'allow')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F09 done, F10 next\n')
  expect('F75: "F09: done" with STATE changed but no "Reviewed through" → blocked', d('git add -A && git commit -m "F09: done"'), 'deny')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F09 done, F10 next\nReviewed through: abc1234\n')
  expect('"F09: done" with STATE.md (+ a new review line) in the commit → allowed', d('git add -A && git commit -m "F09: done"'), 'allow')
  sh(bmuz.repo, 'commit', '-q', '-am', 'STATE: F09 done')
  expect('"F09: done" when STATE changed in a commit since F09 started → allowed', d('git commit --allow-empty -m "F09: done"'), 'allow')
  writeFileSync(join(bmuz.repo, 'notes.md'), 'three\n'); sh(bmuz.repo, 'commit', '-q', '-am', 'F11: first task')
  expect('"F11 + F12: done" with STATE older than F11 → blocked', d('git commit --allow-empty -m "F11 + F12: done"'), 'deny')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F11 done\nReviewed through: abc1234\n')
  expect('F75: STATE changed but the review line is the SAME as before F11 → blocked', d('git add -A && git commit -m "F11: done"'), 'deny')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F11 built; next: /code-review, then write Reviewed through\nReviewed through: abc1234\n')
  expect('F75 (review fix): prose MENTIONING "Reviewed through" changed, the real line didn\'t → blocked', d('git add -A && git commit -m "F11: done"'), 'deny')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F11 done\n**Reviewed through:** def5678\n')
  expect('F75: review line updated during F11, no check:full in the project → allowed', d('git add -A && git commit -m "F11: done"'), 'allow')
  writeFileSync(join(bmuz.repo, 'package.json'), '{ "scripts": { "check:full": "node x" } }\n'); sh(bmuz.repo, 'add', 'package.json'); sh(bmuz.repo, 'commit', '-q', '-m', 'add check:full')
  expect('F75: a project WITH check:full but no "Last full check" → blocked', d('git add -A && git commit -m "F11: done"'), 'deny')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: F11 done\n**Reviewed through:** def5678\n**Last full check:** def5678 — 2026-10-19 37/37\n')
  expect('F75: both lines updated during F11 → allowed', d('git add -A && git commit -m "F11: done"'), 'allow')
  // F80: approved → ✅ in ROADMAP first
  writeFileSync(join(bmuz.repo, '.planning', 'ROADMAP.md'), '# T — Roadmap\n## v0.1 — x ← current\n- 🔨 F11 🎮 Hover — must\n- 🔨 F12 🎮 Wiggle — could\n')
  const notApproved = d('git add -A && git commit -m "F11: done"')
  expect('F80: "F11: done" while ROADMAP still says 🔨 → blocked', notApproved, 'deny')
  expect('…says to set it ✅ in ROADMAP', { result: /F11 ✅|set F11 ✅/.test(notApproved.message) ? 'ok' : 'no', message: notApproved.message }, 'ok')
  writeFileSync(join(bmuz.repo, '.planning', 'ROADMAP.md'), '# T — Roadmap\n## v0.1 — x ← current\n- ✅ F11 🎮 Hover — must\n- 🎛️ F12 🎮 Wiggle — could\n')
  expect('…✅ in ROADMAP → allowed', d('git add -A && git commit -m "F11: done"'), 'allow')
  expect('…🎛️ tuning (tuning goes on) counts too', d('git add -A && git commit -m "F12: done"'), 'allow')
  expect('…a feature not in ROADMAP at all is not blocked by this rule', d('git add -A && git commit -m "F99: done"'), 'allow')
  sh(bmuz.repo, 'add', '-A'); sh(bmuz.repo, 'commit', '-q', '-m', 'roadmap')
  // F80: a stage commit carries STATE.md
  writeFileSync(join(bmuz.repo, '.planning', 'SPRINT.md'), '# Sprint 04 — hover\n')
  expect('F80: "Sprint 04: <goal>" without STATE.md → blocked', d('git add .planning/SPRINT.md && git commit -m "Sprint 04: fanned hand"'), 'deny')
  // the check runs before the line does: an edit earlier on the same line isn't seen — the refusal says so (2026-10-19)
  const sameLine = d('sed -i "s/a/b/" .planning/STATE.md && git add .planning/SPRINT.md && git commit -m "Sprint 04: fanned hand"')
  expect('…an edit earlier on the same line → still blocked, and told to edit in its own command first', { result: sameLine.result === 'deny' && /in its own command first/.test(sameLine.message) ? 'ok' : 'no', message: sameLine.message }, 'ok')
  expect('…a plain refusal (no edit on the line) doesn\'t carry that hint', { result: /in its own command first/.test(d('git add .planning/SPRINT.md && git commit -m "Sprint 04: fanned hand"').message) ? 'no' : 'ok' }, 'ok')
  writeFileSync(join(bmuz.repo, '.planning', 'STATE.md'), 'RESUME HERE: sprint 04 started\n')
  expect('…with STATE.md → allowed', d('git add -A && git commit -m "Sprint 04: fanned hand"'), 'allow')
  expect('"GDD: discover" without STATE → blocked', d('git commit --allow-empty -m "GDD: discover"'), 'deny')
  expect('"GDD + roadmap: fast-track" without STATE → blocked', d('git commit --allow-empty -m "GDD + roadmap: fast-track"'), 'deny')
  expect('"GDD: bigger hands" (a /gdd what-if) → allowed', d('git commit --allow-empty -m "GDD: bigger hands"'), 'allow')
  expect('review: "GDD: define the lobby flow better" (a /gdd change that starts with a stage word) → allowed', d('git commit --allow-empty -m "GDD: define the lobby flow better"'), 'allow')
  expect('…"GDD: build plan — pass 2" is still a stage commit → blocked', d('git commit --allow-empty -m "GDD: build plan — pass 2"'), 'deny')
  expect('F226: "Ideate: the game so far" without STATE → blocked', d('git commit --allow-empty -m "Ideate: the game so far"'), 'deny')
  expect('F226: "TDD + roadmap: build plan" without STATE → blocked', d('git commit --allow-empty -m "TDD + roadmap: build plan"'), 'deny')
  expect('F226: "TDD: faster save notes" (a /tdd change) → allowed', d('git commit --allow-empty -m "TDD: faster save notes"'), 'allow')
  expect('"Sprint 04 done" (archive-sprint) → allowed', d('git commit --allow-empty -m "Sprint 04 done"'), 'allow')
  // F80: helpers' worktrees never go into a commit
  sh(bmuz.repo, 'add', '-A'); sh(bmuz.repo, 'commit', '-q', '-m', 'sprint')
  const wt = join(bmuz.repo, '.claude', 'worktrees', 'agent-1')
  mkdirSync(wt, { recursive: true }); execFileSync('git', ['init', '-q', wt]); writeFileSync(join(wt, 'x.txt'), 'x\n')
  const worktree = d('git add -A && git commit -m "F12: tick"')
  expect('F80: `git add -A && git commit` with a helper worktree in .claude/worktrees/ → blocked', worktree, 'deny')
  expect('…says to add the .gitignore line', { result: /\.claude\/worktrees\//.test(worktree.message) && /\.gitignore/.test(worktree.message) ? 'ok' : 'no', message: worktree.message }, 'ok')
  writeFileSync(join(bmuz.repo, '.gitignore'), '.claude/worktrees/\n')
  expect('…ignored → allowed', d('git add -A && git commit -m "F12: tick"'), 'allow')
  rmSync(bmuz.root, { recursive: true, force: true })
}

function testGuardEdits() {
  console.log('guard-edits — kit copies, piped checks, heredoc code')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-edits-'))
  const game = join(root, 'game')
  mkdirSync(join(game, 'src', 'ui', 'kit'), { recursive: true }); writeFileSync(join(game, 'src', 'ui', 'kit', 'VERSION'), '0.18.0\n')
  mkdirSync(join(game, 'src', 'audio'), { recursive: true }); writeFileSync(join(game, 'src', 'audio', 'VERSION'), '0.3.0\n')
  mkdirSync(join(game, 'src', 'ai'), { recursive: true }) // the game's own AI plug — not a copy
  const edit = file => runHook('guard-edits.mjs', { cwd: game, tool_name: 'Edit', tool_input: { file_path: join(game, file) } })
  const b = cmd => runHook('guard-edits.mjs', bash(game, cmd))
  const ps = cmd => runHook('guard-edits.mjs', pwsh(game, cmd))
  expect("Edit in the game's UI kit copy → blocked", edit('src/ui/kit/Button.tsx'), 'deny')
  expect('…says where to change it', { result: /framework\/ui-kit\/kit\/Button\.tsx/.test(edit('src/ui/kit/Button.tsx').message) ? 'ok' : 'no', message: edit('src/ui/kit/Button.tsx').message }, 'ok')
  expect('Write in the audio copy → blocked', runHook('guard-edits.mjs', { cwd: game, tool_name: 'Write', tool_input: { file_path: join(game, 'src', 'audio', 'engine.ts') } }), 'deny')
  expect("Edit the game's own code → allowed", edit('src/ui/Hud.tsx'), 'allow')
  expect("Edit the game's AI plug (src/ai/, no VERSION) → allowed", edit('src/ai/goals.ts'), 'allow')
  expect('sed -i on a kit copy → blocked', b("sed -i 's/a/b/' src/ui/kit/Button.tsx"), 'deny')
  expect('echo > into a kit copy → blocked', b('echo x > src/audio/new.ts'), 'deny')
  expect('reading a kit copy into a file elsewhere → allowed', b('cat src/ui/kit/Button.tsx > /tmp/copy.txt'), 'allow')
  expect('running the installer → allowed', b('node ../../framework/ui-kit/scripts/install-kit.mjs .'), 'allow')
  // F185: a piped check isn't refused any more — the hook puts `set -o pipefail;` in front (Claude Code's updatedInput)
  const rewrote = (got, cmd) => {
    let updated = ''
    try { updated = JSON.parse(got.message).hookSpecificOutput?.updatedInput?.command || '' } catch {}
    return { result: got.result === 'allow' && updated === `set -o pipefail; ${cmd}` ? 'rewritten' : got.result, message: got.message }
  }
  const pipe = cmd => rewrote(b(cmd), cmd)
  expect('F185: npm test | tail → rewritten with set -o pipefail (was refused)', pipe('npm test | tail -5'), 'rewritten')
  expect('F185: npm run check:fast 2>&1 | grep FAIL → rewritten (was refused)', pipe('npm run check:fast 2>&1 | grep FAIL'), 'rewritten')
  expect('F185: node e2e/game.mjs | tail → rewritten (was refused)', pipe('node e2e/game.mjs | tail -3'), 'rewritten')
  expect('F185: npm test | tail && git commit (a hidden failure would commit) → rewritten, so && stops on a failure', pipe('npm test 2>&1 | tail -5 && git commit -m "x"'), 'rewritten')
  expect('F185: PowerShell npm run lint | Select-Object → allowed as is (pwsh keeps the check\'s exit code and stops &&)', ps('npm run lint | Select-Object -Last 5'), 'allow')
  expect('set -o pipefail; npm test | tail → allowed as is', pipe('set -o pipefail; npm test | tail -5'), 'allow')
  expect('git log | head → not rewritten', pipe('git log --oneline | head -5'), 'allow')
  expect('npm test > out.txt; echo $? → allowed', b('npm test > out.txt 2>&1; echo "exit $?"; tail -30 out.txt'), 'allow')
  expect('npm run check:fast || echo failed → allowed', b('npm run check:fast || echo failed'), 'allow')
  expect('git log | head → allowed', b('git log --oneline | head -5'), 'allow')
  expect('node -e "…`code`…" in bash → blocked (bash runs the backticks)', b('node -e "const s = `.kit > [data-slot]`; console.log(s)"'), 'deny')
  expect("node -e '…`code`…' (single quotes) → allowed", b("node -e 'const s = `x`; console.log(s)'"), 'allow')
  expect('node -e "…\\`escaped\\`…" → allowed', b('node -e "console.log(\\`x\\`)"'), 'allow')
  expect('git commit -m "a `word`" (not a script) → allowed', b('git commit -m "fix the `x` option"'), 'allow')
  expect("python heredoc writing a .ts with a backslash → blocked", b("python - <<'EOF'\nopen('src/a.ts','w').write(\"x.split('\\\\n')\")\nEOF"), 'deny')
  expect("python heredoc, file name in a variable → blocked", b("python - <<'EOF'\np='src/a.mjs'\ns=open(p).read().replace('a','\\\\d')\nopen(p,'w').write(s)\nEOF"), 'deny')
  expect("…even when the text has => and <Tag /> (they read as shell > targets — F102 2026-10-20) → blocked", b("python - <<'EOF'\np='kit/a.test.mjs'\ns=open(p,encoding='utf-8',newline='').read()\ns+='''it('x', () => { f('<Settings />\\\\nb') })'''\nopen(p,'w',encoding='utf-8',newline='').write(s)\nEOF"), 'deny')
  const catHeredoc = b("cat > src/a.ts <<EOF\nconst r = /\\d+/\nEOF")
  expect('cat > a.ts unquoted heredoc with a backslash → blocked, for that reason', { result: catHeredoc.result === 'deny' && /writes a code file/.test(catHeredoc.message) ? 'ok' : 'no', message: catHeredoc.message }, 'ok')
  expect("F185: cat > a.ts <<'EOF' (tag quoted — bash keeps every byte) with a backslash → allowed (was refused)", b("cat > src/a.ts <<'EOF'\nconst r = /\\d+/\nEOF"), 'allow')
  expect("F185: tee a.ts <<\"EOF\" (double-quoted tag) → allowed", b("tee src/a.ts <<\"EOF\"\nconst r = /\\d+/\nEOF"), 'allow')
  expect('F185: sed -i with escapes only in the PATTERN on a .mjs → allowed (was refused)', b("sed -i 's/^\\[x\\] old\\.name/new name/' hooks/x.mjs"), 'allow')
  expect('F185: sed -i whose replacement only escapes the / delimiter on a .ts → allowed', b("sed -i 's/a/b\\/c/' src/a.ts"), 'allow')
  expect('F185: sed -i with \\n in the replacement on a .ts → blocked', b("sed -i 's/a/b\\nc/' src/a.ts"), 'deny')
  expect("F185: python heredoc with a backslash writing a .mjs under ~/Documents/dev/.scratch → allowed (throwaway)", b("python - <<'EOF'\nopen('C:/Users/x/Documents/dev/.scratch/t/a.mjs','w',newline='').write('a\\\\nb')\nEOF"), 'allow')
  expect("F185: …the same into the session scratchpad → allowed", b("python - <<'EOF'\np = 'C:/Users/x/AppData/Local/Temp/claude/s/scratchpad/a.ts'\nopen(p,'w',newline='').write('a\\\\nb')\nEOF"), 'allow')
  expect("F185: …and one into the game AND one into .scratch → still blocked", b("python - <<'EOF'\nopen('/c/x/.scratch/a.mjs','w',newline='').write('a\\\\nb')\nopen('src/b.mjs','w',newline='').write('a\\\\nb')\nEOF"), 'deny')
  expect('python -c writing a .js with a backslash → blocked', b("python -c \"open('a.js','w').write('a\\\\nb')\""), 'deny')
  expect('sed -i with a backslash on a .mjs → blocked (2026-10-18)', b("sed -i 's/^const A = 1$/const A = \\/^v\\\\d+$\\//' hooks/x.mjs"), 'deny')
  expect('sed -i on a .md whose new text names a .mjs → allowed (found in use)', b("sed -i 's/^- Next: `\\/sprint`/- Next: `\\/develop` — install-module.mjs/' .planning/STATE.md"), 'allow')
  expect('sed -i with two "; "-joined edits on a .md naming a .mjs → allowed (found in use)', b("sed -i 's/^- \\[ \\] 🤖 2. `build-ppp.mjs` x/y/; s/^- \\[ \\] 🤖 3. a/b/' .planning/SPRINT.md"), 'allow')
  expect('sed -i with a backslash on a .md → allowed', b("sed -i 's/^- \\[ \\] 🤖 2/- [x] 🤖 2/' .planning/SPRINT.md"), 'allow')
  expect('node --input-type=module -e writing a .mjs with a backslash → blocked (2026-10-18)', b("node --input-type=module -e \"import { writeFileSync } from 'node:fs'; writeFileSync('a.mjs', 'const r = /\\\\d/')\""), 'deny')
  // from the review (2026-10-18)
  expect('grep -rn vitest src | head (a search, not a check) → allowed', b('grep -rn vitest src | head -20'), 'allow')
  expect('npm ls | grep eslint → allowed', b('npm ls | grep eslint'), 'allow')
  expect('PowerShell Get-ChildItem … | Select-String tsc → allowed', ps('Get-ChildItem node_modules/.bin | Select-String tsc'), 'allow')
  expect('a commit message quoting "npm test | tail" → allowed', b('git commit -m "fix: npm test | tail hid a failure"'), 'allow')
  expect('read-only sed -n with "-item" in its pattern → allowed', b('sed -n "/multi-item\\b/p" src/a.ts'), 'allow')
  expect('unquoted heredoc with a backslash into a quoted path with spaces → blocked', b("cat > \"C:/Program Files/x/a.ts\" <<EOF\nconst r = /\\d/\nEOF"), 'deny')
  expect("python heredoc writing a .ts, no backslash, newline='' → allowed", b("python - <<'EOF'\nopen('src/a.ts','w',newline='').write('export {}')\nEOF"), 'allow')
  // F80: Python's text mode turns LF into CRLF on Windows (Glyphtender F71)
  expect("F80: python writing a .ts without newline= → blocked", b("python - <<'EOF'\nopen('src/a.ts','w').write('export {}')\nEOF"), 'deny')
  expect("…Path.write_text without newline= → blocked", b("python -c \"from pathlib import Path; Path('src/a.ts').write_text('x')\""), 'deny')
  expect("…python writing a .md → allowed", b("python - <<'EOF'\nopen('notes.md','w').write('x')\nEOF"), 'allow')
  expect("…binary mode 'wb' → allowed", b("python - <<'EOF'\nopen('src/a.ts','wb').write(b'x')\nEOF"), 'allow')
  // F80: servers stop with stop-servers.mjs
  const killed = b('taskkill //PID 1234 //F')
  expect('F80: taskkill → blocked, names stop-servers.mjs', { result: killed.result === 'deny' && /stop-servers\.mjs/.test(killed.message) ? 'ok' : 'no', message: killed.message }, 'ok')
  expect('…PowerShell Stop-Process → blocked', ps('Stop-Process -Id 1234 -Force'), 'deny')
  expect('…npx kill-port 5173 → blocked', b('npx kill-port 5173'), 'deny')
  expect('…kill $(lsof -t -i:5173) → blocked', b('kill $(lsof -t -i:5173)'), 'deny')
  expect('…stop-servers.mjs itself → allowed', b('node ~/.claude/config/bmuz/scripts/stop-servers.mjs 5173'), 'allow')
  // 9 (framework sprint 41): npm ci / install while a running process uses that folder's packages
  const usesPackages = spawn('node', ['-e', 'setInterval(() => {}, 1000)', join(game, 'node_modules', 'vite', 'bin', 'vite.js')], { stdio: 'ignore' })
  const held = b('npm ci')
  expect('9: npm ci while a server uses node_modules → blocked, names stop-servers.mjs', { result: held.result === 'deny' && /stop-servers\.mjs/.test(held.message) ? 'ok' : 'no', message: held.message }, 'ok')
  expect('…npm install in that folder → blocked', b('npm install'), 'deny')
  expect('…npm ci in another folder → allowed', b('cd .. && npm ci'), 'allow')
  expect('…npm install -g → allowed', b('npm install -g some-tool'), 'allow')
  usesPackages.kill()
  for (let i = 0; i < 40 && b('npm ci').result === 'deny'; i++) spawnSync('node', ['-e', 'setTimeout(()=>{},100)'])
  expect('…the server stopped → npm ci allowed', b('npm ci'), 'allow')
  expect('…a commit message mentioning taskkill → allowed', b('git commit -m "never taskkill a server"'), 'allow')
  expect('review: searching for taskkill (grep -rn taskkill …) → allowed', b('grep -rn taskkill ~/.claude/config/bmuz/scripts'), 'allow')
  expect('review: Get-Help Stop-Process → allowed', ps('Get-Help Stop-Process'), 'allow')
  expect('…Get-Process node | Stop-Process → blocked', ps('Get-Process -Name node | Stop-Process'), 'deny')
  expect("review: python reading src/**/*.ts and writing report.json → allowed", b("python - <<'EOF'\nimport glob, json\nfiles = glob.glob('src/**/*.ts', recursive=True)\nopen('report.json','w').write(json.dumps(files))\nEOF"), 'allow')
  expect("…python writing a .ts held in a variable → blocked", b("python - <<'EOF'\np = 'src/a.ts'\nopen(p,'w').write('x')\nEOF"), 'deny')
  expect("review: python with a backslash writing STATE.md whose text names merge.mjs → allowed (it writes no code)", b("python - <<'EOF'\np = 'STATE.md'\ns = 'new merge.mjs + live-check.mjs; nl = \\\\r\\\\n'\nopen(p,'w',newline='').write(s)\nEOF"), 'allow')
  expect("…the same backslash script writing a .mjs → still blocked", b("python - <<'EOF'\np = 'hooks/x.mjs'\nopen(p,'w',newline='').write('a\\\\nb')\nEOF"), 'deny')
  expect("found in use: python writing SPRINT.md whose long note has a quoted span ending in .mjs (+ a backslash) → allowed", b("python - <<'EOF'\np='.planning/SPRINT.md'\ns = open(p).read()\ns += \"- it said 'archive it' then lib.mjs' and \\\\n more\"\nopen(p,'w',newline='').write(s)\nEOF"), 'allow')
  // F80: throwaway copies go in ~/Documents/dev/.scratch/, never straight in the home folder
  const home = join(root, 'home'); mkdirSync(join(home, 'Documents', 'dev'), { recursive: true }); mkdirSync(join(home, 'AppData'))
  process.env.BMUZ_HOME = home
  const hb = cmd => runHook('guard-edits.mjs', bash(home, cmd))
  const spike = hb(`mkdir -p "${join(home, 'spike')}"`)
  expect('F80: mkdir a new folder in the home folder → blocked, points to .scratch', { result: spike.result === 'deny' && /\.scratch/.test(spike.message) ? 'ok' : 'no', message: spike.message }, 'ok')
  expect('…cp -r a game into ~/ppp-proof → blocked', hb(`cp -r "${game}" "${join(home, 'ppp-proof')}"`), 'deny')
  expect('…git worktree add ~/wt → blocked', hb(`git worktree add "${join(home, 'wt')}" main`), 'deny')
  expect('…a relative mkdir while sitting in the home folder → blocked', hb('mkdir proof-shots'), 'deny')
  expect('…Write a new file straight into the home folder → blocked', runHook('guard-edits.mjs', { cwd: home, tool_name: 'Write', tool_input: { file_path: join(home, 'shot.png') } }), 'deny')
  expect('…mkdir under ~/Documents/dev/.scratch → allowed', hb(`mkdir -p "${join(home, 'Documents', 'dev', '.scratch', 'goops-proof')}"`), 'allow')
  expect('…a dot-folder (~/.claude) → allowed', runHook('guard-edits.mjs', { cwd: home, tool_name: 'Write', tool_input: { file_path: join(home, '.claude', 'x.md') } }), 'allow')
  expect('…an existing home folder (AppData) → allowed', hb(`mkdir -p "${join(home, 'AppData', 'tmp')}"`), 'allow')
  expect('…mkdir inside a game → allowed', b('mkdir -p src/new'), 'allow')
  delete process.env.BMUZ_HOME
  expect('heredoc writing a .md with a backslash → allowed', b("cat > notes.md <<'EOF'\nuse \\d\nEOF"), 'allow')
  expect('commit message heredoc with a backslash and "-> a.ts" → allowed', b("git commit -F - <<'EOF'\nF08: regex \\d -> a.ts\nEOF"), 'allow')
  // F185 GE11: the same refusal / failure 3 times in a row → "This approach isn't working. Reassessing."
  let tn = 0
  const tries = (results) => {
    const path = join(root, `tries-${tn++}.jsonl`)
    const entries = results.flatMap(([command, error], i) => [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `t${i}`, is_error: Boolean(error), content: error || 'ok' }] } },
    ])
    writeFileSync(path, entries.map(e => JSON.stringify(e)).join('\n'))
    const got = runHook('guard-edits.mjs', { ...bash(game, 'ls'), session_id: `strike-${tn}`, transcript_path: path })
    return { result: /This approach isn't working\. Reassessing/.test(got.message) ? 'noted' : 'quiet', message: got.message }
  }
  const refused = 'PreToolUse:Bash hook error: Blocked: this writes a code file through a heredoc'
  expect('F185 GE11: the same hook refusal 3 times in a row → noted', tries([['a', refused], ['b', refused], ['c', refused]]), 'noted')
  expect('F185 GE11: the same command failing 3 times → noted', tries([['npm test', 'Exit code 1'], ['npm test', 'Exit code 1'], ['npm test', 'Exit code 1']]), 'noted')
  expect('F185 GE11: only 2 → quiet', tries([['ls', ''], ['a', refused], ['b', refused]]), 'quiet')
  expect('F185 GE11: 3 different failures → quiet', tries([['npm test', 'Exit code 1'], ['tsc', 'Exit code 2'], ['a', refused]]), 'quiet')
  const fourth = join(root, 'tries-fourth.jsonl')
  writeFileSync(fourth, [0, 1, 2].flatMap(i => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: `f${i}`, name: 'Bash', input: { command: 'x' } }] } }, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `f${i}`, is_error: true, content: refused }] } }]).map(e => JSON.stringify(e)).join('\n'))
  const again = runHook('guard-edits.mjs', { ...bash(game, "cat > src/a.ts <<EOF\nconst r = /\\d+/\nEOF"), session_id: 'strike-fourth', transcript_path: fourth })
  expect('F185 GE11: …a 4th try that is refused again → the refusal carries the note', { result: again.result === 'deny' && /Reassessing/.test(again.message) ? 'ok' : 'no', message: again.message }, 'ok')
  rmSync(root, { recursive: true, force: true })
}

// A TypeScript repo that uses the framework's own TypeScript (a junction, nothing downloaded).
function makeTsRepo() {
  const { root, repo } = makeRepo()
  const typescript = join(HOOKS, '..', '..', '..', '..', 'Documents', 'dev', 'framework', 'devkit', 'node_modules', 'typescript')
  mkdirSync(join(repo, 'node_modules'))
  symlinkSync(typescript, join(repo, 'node_modules', 'typescript'), 'junction')
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
  writeFileSync(join(repo, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, include: ['src'] }))
  mkdirSync(join(repo, 'src'))
  writeFileSync(join(repo, 'src', 'ok.ts'), 'export const n: number = 1\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'ts')
  return { root, repo }
}

function testCommitTypecheck() {
  console.log('commit-typecheck — no commit with a type error')
  const { root, repo } = makeTsRepo()
  const c = cmd => runHook('commit-typecheck.mjs', bash(repo, cmd))
  writeFileSync(join(repo, 'notes.md'), 'hi\n'); sh(repo, 'add', 'notes.md')
  expect('no TypeScript staged → allowed', c('git commit -m "notes"'), 'allow')
  writeFileSync(join(repo, 'src', 'ok.ts'), 'export const n: number = 2\n'); sh(repo, 'add', '.')
  expect('good TypeScript → allowed', c('git commit -m "two"'), 'allow')
  writeFileSync(join(repo, 'src', 'bad.ts'), 'export const s: string = 1\n'); sh(repo, 'add', '.')
  const broken = c('git commit -m "broken"')
  expect('type error staged → blocked', broken, 'deny')
  expect('…and the message names the error', { result: /bad\.ts.*TS2322/s.test(broken.message) ? 'deny' : 'allow', message: broken.message }, 'deny')
  // the type check looks at the working folder, so a broken file not yet added still blocks (the build would fail too)
  expect('broken untracked file + commit -am → blocked', (sh(repo, 'reset', '-q'), c('git commit -am "x"')), 'deny')
  expect('…message says where', { result: broken.message.includes('in the project') ? 'deny' : 'allow', message: broken.message }, 'deny')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'broken on purpose')
  writeFileSync(join(repo, 'src', 'ok.ts'), 'export const n: number = 3\n')
  expect('tracked file changed + -am, project broken → blocked', c('git commit -am "x"'), 'deny')
  expect('--dry-run → allowed', c('git commit --dry-run -am "x"'), 'allow')
  rmSync(root, { recursive: true, force: true })

  const fresh = makeTsRepo() // good code, then a broken NEW file nobody has staged yet
  const f = cmd => runHook('commit-typecheck.mjs', bash(fresh.repo, cmd))
  writeFileSync(join(fresh.repo, 'src', 'later.ts'), 'export const t: string = 2\n')
  expect('`git add -A && git commit` with a broken new file → blocked (found in a real try)', f('git add -A && git commit -m "try"'), 'deny')
  writeFileSync(join(fresh.repo, 'doc.md'), 'x\n'); sh(fresh.repo, 'add', 'doc.md')
  expect('same broken file, but only a doc committed → allowed', f('git commit -m "doc"'), 'allow')
  writeFileSync(join(fresh.repo, 'src', 'ok.ts'), 'export const n: number = "no"\n') // tracked file, broken, not staged
  expect('`git commit -m x src/ok.ts` → blocked (paths on the commit line)', f('git commit -m "x" src/ok.ts'), 'deny')
  expect('`git stage -A && git commit` → blocked', f('git stage -A && git commit -m "x"'), 'deny')
  expect('the type check leaves no files behind (no .tsbuildinfo, no .js)', { result: sh(fresh.repo, 'status', '--porcelain', '--ignored').split('\n').some(l => /tsbuildinfo|\.js$/.test(l)) ? 'no' : 'ok', message: sh(fresh.repo, 'status', '--porcelain', '--ignored') }, 'ok')
  // a starter whose module copies aren't installed (gitignored since F186): the refusal names the one command
  writeFileSync(join(fresh.repo, 'src', 'ok.ts'), 'export const n: number = 2\n'); rmSync(join(fresh.repo, 'src', 'later.ts'))
  mkdirSync(join(fresh.repo, 'scripts'), { recursive: true }); writeFileSync(join(fresh.repo, 'scripts', 'install-modules.mjs'), '// fills the module copies\n')
  writeFileSync(join(fresh.repo, 'src', 'online.ts'), "import { room } from './rooms/server/roomServer'\nexport const r = room\n")
  const missing = f('git add -A && git commit -m "x"')
  expect('module copies missing → blocked, and says `npm run install-modules`', { result: missing.result === 'deny' && /npm run install-modules/.test(missing.message) ? 'deny' : 'allow', message: missing.message }, 'deny')
  // …and a copy that's there but older than the code using it (sprint 60: F191's merge, TS2305)
  mkdirSync(join(fresh.repo, 'src', 'ui', 'kit'), { recursive: true }); writeFileSync(join(fresh.repo, 'src', 'ui', 'kit', 'index.ts'), 'export const old = 1\n')
  writeFileSync(join(fresh.repo, 'src', 'online.ts'), "import { liveSetting } from './ui/kit'\nexport const r = liveSetting\n")
  const stale = f('git add -A && git commit -m "x"')
  expect('…a module copy older than the code (no such export) → says it too', { result: stale.result === 'deny' && /install-modules -- --all/.test(stale.message) ? 'deny' : 'allow', message: stale.message }, 'deny')
  rmSync(join(fresh.repo, 'src', 'ui'), { recursive: true, force: true })
  writeFileSync(join(fresh.repo, 'src', 'online.ts'), "import { room } from './rooms/server/roomServer'\nexport const r = room\n")
  rmSync(join(fresh.repo, 'scripts'), { recursive: true, force: true })
  expect('…the same missing import in a project with no install-modules script → no hint', { result: /install-modules/.test(f('git add -A && git commit -m "x"').message) ? 'hint' : 'none', message: '' }, 'none')
  rmSync(fresh.root, { recursive: true, force: true })

  // F80: a bug fix commit needs the whole suite green (/bug "verify")
  const bugRepo = makeRepo()
  const b = cmd => runHook('commit-typecheck.mjs', bash(bugRepo.repo, cmd))
  const marker = join(bugRepo.root, 'runs.txt')
  process.env.BMUZ_TEST_MARK = marker
  const runs = () => (existsSync(marker) ? readFileSync(marker, 'utf8').length : 0)
  const check = exitCode => JSON.stringify({ scripts: { 'check:fast': `node -e "require('fs').appendFileSync(process.env.BMUZ_TEST_MARK,'x');console.log('SUITE OUTPUT');process.exit(${exitCode})"` } })
  mkdirSync(join(bugRepo.repo, '.planning')); writeFileSync(join(bugRepo.repo, '.planning', 'STATE.md'), '## ▶ RESUME HERE\n')
  writeFileSync(join(bugRepo.repo, 'package.json'), check(1))
  const red = b('git add -A && git commit -m "Fix B014: dice pulse"')
  expect('F80: "Fix B014: …" with check:fast red → blocked', red, 'deny')
  expect('…shows the suite output', { result: /SUITE OUTPUT/.test(red.message) ? 'ok' : 'no', message: red.message }, 'ok')
  expect('review: "(suite already red: B015)" but B015 not logged → blocked', b('git add -A && git commit -m "Fix B014: dice pulse (suite already red: B015)"'), 'deny')
  writeFileSync(join(bugRepo.repo, '.planning', 'BUGS.md'), '# Bugs\n## Open\n### B015 · P2 · the score test was red before\n')
  expect('…B015 logged in BUGS.md → allowed (on record, not hostage)', b('git add -A && git commit -m "Fix B014: dice pulse (suite already red: B015)"'), 'allow')
  expect('a normal commit is not checked here (stop-check-fast does it at hand-back)', b('git add -A && git commit -m "F08: tick"'), 'allow')
  writeFileSync(join(bugRepo.repo, 'package.json'), check(0))
  const before = runs()
  expect('…check:fast green → allowed', b('git add -A && git commit -m "Fix B014: dice pulse"'), 'allow')
  expect('…the same code again → not run twice (green record)', { result: (b('git commit -am "Fix B014: dice pulse"'), runs() === before + 1) ? 'ok' : 'no', message: `runs ${runs() - before}` }, 'ok')
  rmSync(join(bugRepo.repo, '.planning'), { recursive: true })
  writeFileSync(join(bugRepo.repo, 'package.json'), check(1))
  expect('not a BMUZ project (no STATE.md) → not checked', b('git add -A && git commit -m "Fix B014: x"'), 'allow')
  delete process.env.BMUZ_TEST_MARK
  rmSync(bugRepo.root, { recursive: true, force: true })
}

const DEPLOY_WORKFLOW = 'name: Deploy to GitHub Pages\n\non:\n  push:\n    branches:\n      - main\n\n  workflow_dispatch:\n\njobs:\n  deploy:\n    steps:\n      - uses: actions/deploy-pages@v4\n'

function commitFile(repo, file, text, message) {
  mkdirSync(dirname(join(repo, file)), { recursive: true })
  writeFileSync(join(repo, file), text)
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', message)
}

function smoke(repo) {
  return spawnSync('node', [join(HOOKS, 'smoke-pass.mjs')], { cwd: repo, encoding: 'utf8' })
}

function testLivePush() {
  console.log('live-push — nothing goes live without a smoke pass')
  const { root, repo } = makeRepo()
  const p = cmd => runHook('live-push.mjs', bash(repo, cmd))
  expect('no deploy workflow → push main allowed', p('git push origin main'), 'allow')
  commitFile(repo, '.github/workflows/checks.yml', 'name: Checks\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      # plays the starter online through wrangler dev (a comment)\n      - run: npm test # no deploy here\n', 'checks')
  expect('a checks workflow whose COMMENTS say "wrangler" / "deploy" is not a deploy → push allowed (framework sprint 42)', p('git push origin main'), 'allow')
  commitFile(repo, '.github/workflows/deploy.yml', DEPLOY_WORKFLOW, 'deploy')
  commitFile(repo, 'package.json', JSON.stringify({ scripts: { smoke: 'node -e "process.exit(0)"', deploy: 'echo' } }), 'pkg')
  expect('no smoke pass → push main blocked', p('git push origin main'), 'deny')
  expect('…bare `git push` on main blocked', p('git push'), 'deny')
  expect('work branch push allowed', p('git push origin dev/open'), 'allow')
  expect('push dev:main blocked', p('git push origin dev/open:main'), 'deny')
  expect('push main --tags blocked', p('git push origin main --tags'), 'deny')
  expect('push origin @ blocked', p('git push origin @'), 'deny')
  expect('(git push) blocked', p('(git push)'), 'deny')
  expect('ENV=x npx --yes wrangler@3 deploy blocked', p('CLOUDFLARE_ACCOUNT_ID=1 npx --yes wrangler@3 deploy'), 'deny')
  expect('tags only allowed', p('git push --tags'), 'allow')
  expect('npm run deploy blocked', p('npm run deploy'), 'deny')
  expect('dry-run allowed', p('git push --dry-run origin main'), 'allow')

  const pass = smoke(repo)
  expect('smoke-pass.mjs records a pass', { result: pass.status === 0 ? 'ok' : 'no', message: pass.stdout }, 'ok')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'smoke pass')
  expect('after the pass → push main allowed', p('git push origin main'), 'allow')
  commitFile(repo, '.planning/STATE.md', 'notes\n', 'save')
  commitFile(repo, 'README.md', 'docs\n', 'docs')
  expect('docs-only commits since the pass → allowed', p('git push'), 'allow')
  expect('npm run deploy after the pass → allowed', p('npm run deploy'), 'allow')
  const bugs = '# T — Bugs\nOpen: 1 (P0 1 · P1 0 · P2 0 · P3 0)\n## Open\n### B001 · P0 · open · found 2026-10-18\nThe game crashes on start\n## Fixed (newest first)\n'
  commitFile(repo, '.planning/BUGS.md', bugs, 'bug')
  const blockedByBug = p('git push origin main')
  expect('an open P0 in BUGS.md → push main blocked', blockedByBug, 'deny')
  expect('…names the bug', { result: /B001/.test(blockedByBug.message) ? 'ok' : 'no', message: blockedByBug.message }, 'ok')
  commitFile(repo, '.planning/BUGS.md', bugs.replace('P0 · open', 'P0 · verified 2026-10-18 · Guarded by: e2e/a.mjs'), 'bug fixed')
  expect('P0 verified → allowed again', p('git push origin main'), 'allow')
  writeFileSync(join(repo, 'a.txt'), 'changed but not committed\n')
  expect('deploy with uncommitted code → blocked', p('npm run deploy'), 'deny')
  expect('`git commit -am && git push` with new code → blocked', p('git commit -am "x" && git push origin main'), 'deny')
  expect('`git merge && git push` → blocked (push on its own line)', p('git merge dev/open && git push origin main'), 'deny')
  expect('a plain push of the passed code still allowed', p('git push origin main'), 'allow')
  sh(repo, 'checkout', '-q', 'a.txt')
  commitFile(repo, 'src/game.ts', 'export {}\n', 'code')
  const late = p('git push origin main')
  expect('code since the pass → blocked', late, 'deny')
  expect('…message lists the file', { result: late.message.includes('src/game.ts') ? 'deny' : 'allow', message: late.message }, 'deny')

  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { smoke: 'node -e "process.exit(3)"' } }))
  sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'failing smoke')
  const before = readFileSync(join(repo, '.planning', 'smoke-pass'), 'utf8')
  const failing = smoke(repo)
  expect('failing smoke → nothing recorded', { result: failing.status !== 0 && readFileSync(join(repo, '.planning', 'smoke-pass'), 'utf8') === before ? 'ok' : 'no', message: failing.stdout }, 'ok')
  writeFileSync(join(repo, 'b.txt'), 'uncommitted\n')
  const dirty = smoke(repo)
  expect('uncommitted code → smoke-pass refuses', { result: dirty.status !== 0 && /Commit/.test(dirty.stdout) ? 'ok' : 'no', message: dirty.stdout }, 'ok')
  rmSync(root, { recursive: true, force: true })
}

function testStopCheckFast() {
  console.log('stop-check-fast — /develop never stops on broken code')
  const { root, repo } = makeRepo()
  const marker = join(root, 'runs.txt') // outside the repo: counts how often check:fast really ran
  process.env.BMUZ_TEST_MARK = marker
  const runs = () => (existsSync(marker) ? readFileSync(marker, 'utf8').length : 0)
  const stop = (extra = {}) => runHook('stop-check-fast.mjs', { cwd: repo, hook_event_name: 'Stop', stop_hook_active: false, ...extra })
  const check = exitCode => JSON.stringify({ scripts: { 'check:fast': `node -e "require('fs').appendFileSync(process.env.BMUZ_TEST_MARK,'x');console.log('CHECK OUTPUT');process.exit(${exitCode})"` } })

  expect('no check:fast script → allowed', stop(), 'allow')
  commitFile(repo, 'package.json', check(0), 'green check')
  expect('green → allowed', stop(), 'allow')
  expect('…it ran once', { result: runs() === 1 ? 'ok' : 'no', message: `runs=${runs()}` }, 'ok')
  stop()
  expect('nothing changed → not run again', { result: runs() === 1 ? 'ok' : 'no', message: `runs=${runs()}` }, 'ok')
  commitFile(repo, '.planning/STATE.md', 'notes\n', 'docs')
  writeFileSync(join(repo, 'NOTES.md'), 'draft\n')
  stop()
  expect('docs-only changes → not run again', { result: runs() === 1 ? 'ok' : 'no', message: `runs=${runs()}` }, 'ok')
  writeFileSync(join(repo, 'package.json'), check(1))
  const red = stop()
  expect('code changed + red → blocked', red, 'block')
  expect('…with the check output', { result: red.message.includes('CHECK OUTPUT') ? 'ok' : 'no', message: red.message }, 'ok')
  expect('already continuing (stop_hook_active) → allowed', stop({ stop_hook_active: true }), 'allow')
  // F80 review: global now, so a turn that only answered a question never runs it (nor gets sent back for red WIP)
  const turnFile = (tools) => { const p = join(root, `turn${tools.length}.jsonl`); writeFileSync(p, [{ type: 'user', message: { content: 'what does F08 do?' } }, ...tools.map(t => ({ type: 'assistant', message: { content: [{ type: 'tool_use', ...t }] } }))].map(e => JSON.stringify(e)).join('\n')); return p }
  const beforeQ = runs()
  expect('F80: question-only turn, code red → allowed, check not run', stop({ transcript_path: turnFile([]) }), 'allow')
  expect('…it really did not run', { result: runs() === beforeQ ? 'ok' : 'no', message: `runs ${runs() - beforeQ}` }, 'ok')
  expect('…a turn that edited a file → checked (red → blocked)', stop({ transcript_path: turnFile([{ name: 'Edit', input: { file_path: join(repo, 'a.txt') } }]) }), 'block')
  writeFileSync(join(repo, 'new.ts'), 'export {}\n')
  expect('still red after a new file → blocked', stop(), 'block')
  // F185: a game's check:full / screenshot run holds e2e-shots/.check-lock — no second heavy run beside it
  mkdirSync(join(repo, 'e2e-shots'), { recursive: true })
  writeFileSync(join(repo, 'e2e-shots', '.check-lock'), `${process.pid} 10:00:00 PM`) // this test process = a live run
  const beforeFull = runs()
  expect('F185: a full check run holds e2e-shots/.check-lock → not run, not sent back (allowed)', stop(), 'allow')
  expect('F185: …it really did not run', { result: runs() === beforeFull ? 'ok' : 'no', message: `runs ${runs() - beforeFull}` }, 'ok')
  writeFileSync(join(repo, 'e2e-shots', '.check-lock'), '999999 10:00:00 PM') // a run that died
  expect('F185: …a lock left by a dead run → checked as usual (red → blocked)', stop(), 'block')
  rmSync(join(repo, 'e2e-shots'), { recursive: true, force: true })
  // A shell left in a helper's worktree (framework sprint 48) checks the project, not the helper's copy: the worktree
  // holds the committed green check, the project's own folder the red one
  const helper = join(repo, '.claude', 'worktrees', 'agent-x')
  sh(repo, 'worktree', 'add', '-q', helper)
  expect('cwd in a worktree, no project folder known → that worktree is checked (green)', stop({ cwd: helper }), 'allow')
  process.env.CLAUDE_PROJECT_DIR = repo
  expect('cwd left in a helper\'s .claude/worktrees/ → the project is checked (red → blocked)', stop({ cwd: helper }), 'block')
  delete process.env.CLAUDE_PROJECT_DIR
  sh(repo, 'worktree', 'remove', '--force', helper)
  // One check:fast at a time per project (Goops 2026-10-19: two runs both build into dist/ and break each other).
  // A stand-in for "another session's run": holds the lock, optionally records a pass on this exact code, then exits.
  const lock = join(repo, '.git', 'bmuz-check.lock')
  const holderFile = join(root, 'holder.mjs')
  writeFileSync(holderFile, `import { writeFileSync } from 'node:fs'\nimport { codeFingerprint } from ${JSON.stringify(new URL('./lib.mjs', import.meta.url).href)}\nconst [lock, repo, ms, passes] = process.argv.slice(2)\nwriteFileSync(lock, process.pid + ' ' + Date.now())\nsetTimeout(() => { if (passes === 'pass') writeFileSync(repo + '/.git/bmuz-last-green', codeFingerprint(repo) + '\\n'); process.exit(0) }, Number(ms))\n`)
  const holdFor = (ms, passes = '') => { const h = spawn('node', [holderFile, lock, repo, String(ms), passes], { stdio: 'ignore' }); for (let i = 0; i < 100 && !existsSync(lock); i++) spawnSync('node', ['-e', 'setTimeout(()=>{},50)']); return h }
  process.env.BMUZ_LOCK_WAIT_MS = '1500'
  let before = runs()
  const holder = holdFor(30_000)
  expect('Goops note: another check:fast is running here (lock held) → this one waits, then leaves it (allowed)', stop(), 'allow')
  expect('…and did not start a second run', { result: runs() === before ? 'ok' : 'no', message: `runs ${runs() - before}` }, 'ok')
  holder.kill()
  for (let i = 0; i < 40 && (() => { try { process.kill(holder.pid, 0); return true } catch { return false } })(); i++) spawnSync('node', ['-e', 'setTimeout(()=>{},50)'])
  expect('…a lock left by a run that died → taken over, the check runs (red → blocked)', stop(), 'block')
  expect('…the lock is freed afterwards', { result: existsSync(lock) ? 'no' : 'ok', message: '' }, 'ok')
  process.env.BMUZ_LOCK_WAIT_MS = '8000'
  before = runs()
  holdFor(1000, 'pass')
  expect('…the other run passes this exact code while we wait → its pass is reused (allowed, no second run)', stop(), 'allow')
  expect('…no second run', { result: runs() === before ? 'ok' : 'no', message: `runs ${runs() - before}` }, 'ok')
  delete process.env.BMUZ_LOCK_WAIT_MS
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { 'check:fast': 'node -e "setTimeout(() => {}, 60000)"' } }))
  process.env.BMUZ_STOP_LIMIT_MS = '2000'
  const started = Date.now()
  const slow = stop()
  delete process.env.BMUZ_STOP_LIMIT_MS
  expect('slow check → stopped at the time limit and reported', { result: slow.result === 'block' && /ran over/.test(slow.message) && Date.now() - started < 20_000 ? 'ok' : 'no', message: `${Date.now() - started} ms: ${slow.message}` }, 'ok')
  rmSync(root, { recursive: true, force: true })
}

function testCheckUiEdit() {
  console.log('check-ui-edit — UI rules checked right after an edit')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-ui-'))
  const goopsKit = join(HOOKS, '..', '..', '..', '..', 'Documents', 'dev', 'games', 'goops', 'src', 'ui', 'kit')
  cpSync(goopsKit, join(root, 'src', 'ui', 'kit'), { recursive: true }) // a copy — Goops itself is never touched
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { 'check:ui': 'node src/ui/kit/check-ui.mjs src/ui --css src' } }))
  const edit = file => runHook('check-ui-edit.mjs', { cwd: root, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(root, file) } })
  mkdirSync(join(root, 'src', 'game'))
  writeFileSync(join(root, 'src', 'ui', 'Good.tsx'), 'export const Good = () => <div className="x" />\n')
  expect('clean UI file → quiet', edit('src/ui/Good.tsx'), 'allow')
  writeFileSync(join(root, 'src', 'ui', 'Bad.tsx'), "export const Bad = () => <div style={{ color: 'red' }} />\n")
  const bad = edit('src/ui/Bad.tsx')
  expect('inline style → Claude told', bad, 'block')
  expect('…names the file and line', { result: /src\/ui\/Bad\.tsx/.test(bad.message) && /Bad\.tsx:1/.test(bad.message.split('\\').join('/')) ? 'ok' : 'no', message: bad.message }, 'ok')
  expect('another file edited → old problem elsewhere not repeated', edit('src/ui/Good.tsx'), 'allow')
  expect('file outside src → ignored', edit('notes.ts'), 'allow')
  expect('game without the UI kit → ignored', runHook('check-ui-edit.mjs', { tool_name: 'Edit', tool_input: { file_path: join(tmpdir(), 'x', 'src', 'ui', 'a.tsx') } }), 'allow')
  rmSync(root, { recursive: true, force: true })
}

function testLintEdit() {
  console.log('lint-edit — ESLint on the one file Claude just edited')
  // A tiny project: a flat config with one plain rule (no plugins), and node_modules/eslint linked to Glyphtender's
  // real eslint (a junction — nothing downloaded, Glyphtender untouched).
  const realEslint = join(HOOKS, '..', '..', '..', '..', 'Documents', 'dev', 'games', 'glyphtender', 'node_modules', 'eslint')
  if (!existsSync(realEslint)) { console.log('  (skipped: Glyphtender has no node_modules/eslint on this machine)'); return }
  const root = mkdtempSync(join(tmpdir(), 'bmuz-lint-'))
  const makeProject = (name, packageName, withEslint = true) => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: packageName }))
    writeFileSync(join(dir, 'eslint.config.mjs'), "export default [{ ignores: ['kit/**'] }, { files: ['**/*.{js,mjs,ts}'], languageOptions: { globals: { console: 'readonly' } }, rules: { 'no-unused-vars': 'error', 'no-console': 'warn', 'no-undef': 'error' } }]\n")
    if (withEslint) { mkdirSync(join(dir, 'node_modules')); symlinkSync(realEslint, join(dir, 'node_modules', 'eslint'), 'junction') }
    return dir
  }
  const edit = (file, tool = 'Edit') => runHook('lint-edit.mjs', { hook_event_name: 'PostToolUse', tool_name: tool, tool_input: { file_path: file } })
  const write = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); return file }
  const BAD = 'const unused = 1\nexport const used = 2\n'

  const game = makeProject('game', 'some-game')
  expect('clean file → quiet', edit(write(join(game, 'src', 'good.js'), 'export const a = 1\n')), 'allow')
  expect('only a warning (console.log) → quiet', edit(write(join(game, 'src', 'warn.js'), 'console.log(1)\nexport const a = 1\n')), 'allow')
  // F185: at edit time only what can't wait (a parse error, an undefined name); the rest once at the end of the turn
  expect('F185: unused variable → quiet at edit time (was told at once — it is said at turn end now)', edit(write(join(game, 'src', 'bad.js'), BAD), 'Write'), 'allow')
  const undef = edit(write(join(game, 'src', 'undef.js'), 'export const a = notDefinedAnywhere + 1\n'))
  expect('F185: an undefined name → Claude told at once', undef, 'block')
  expect('…names the file, line and rule', { result: /src\/undef\.js:1:18/.test(undef.message) && /no-undef/.test(undef.message) ? 'ok' : 'no', message: undef.message }, 'ok')
  expect('F185: a parse error → Claude told at once', edit(write(join(game, 'src', 'broken.js'), 'export const a = (\n')), 'block')
  expect('a game keeps its ignores (its kit copy) → quiet', edit(write(join(game, 'kit', 'copy.js'), 'export const a = nope\n')), 'allow')
  expect('file under node_modules / dist → skipped', edit(write(join(game, 'dist', 'out.js'), 'export const a = nope\n')), 'allow')
  expect('not a code file (.css) → skipped', edit(write(join(game, 'src', 'a.css'), 'a { }\n')), 'allow')

  const framework = makeProject('framework', 'game-framework')
  expect('framework checkout: nothing ignored (--no-ignore) → Claude told', edit(write(join(framework, 'kit', 'part.js'), 'export const a = nope\n')), 'block')

  // F185: LE3 (stop-check-fast) — the turn's edited files, every lint rule, once when the turn ends
  let turnN = 0
  const turnEnd = (files) => {
    const path = join(root, `turn-${turnN++}.jsonl`)
    const entries = [{ type: 'user', message: { content: 'go' } }, ...files.map(f => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: f } }] } }))]
    writeFileSync(path, entries.map(e => JSON.stringify(e)).join('\n'))
    return runHook('stop-check-fast.mjs', { hook_event_name: 'Stop', cwd: root, session_id: `lint-${turnN}`, transcript_path: path })
  }
  rmSync(join(game, 'src', 'broken.js')); rmSync(join(game, 'src', 'undef.js'))
  const atEnd = turnEnd([join(game, 'src', 'bad.js'), join(game, 'src', 'good.js')])
  expect('F185: turn end — the unused variable in a file edited this turn → sent back', atEnd, 'block')
  expect('…names the file, line and rule', { result: /src\/bad\.js:1:7/.test(atEnd.message) && /no-unused-vars/.test(atEnd.message) ? 'ok' : 'no', message: atEnd.message }, 'ok')
  expect('F185: turn end — only clean files edited → quiet', turnEnd([join(game, 'src', 'good.js')]), 'allow')
  expect('F185: turn end — a file with errors NOT edited this turn → quiet', turnEnd([join(game, 'src', 'a.css')]), 'allow')
  expect('F185: turn end — a game\'s kit copy edited → quiet (its ignores kept)', turnEnd([join(game, 'kit', 'copy.js')]), 'allow')

  const bare = makeProject('bare', 'not-installed', false)
  const notInstalled = edit(write(join(bare, 'src', 'bad.js'), BAD))
  expect('F80: no local eslint (never downloads) → Claude told once to run npm install', notInstalled, 'block')
  expect('…names npm install', { result: /npm install/.test(notInstalled.message) ? 'ok' : 'no', message: notInstalled.message }, 'ok')
  expect('…only once per session (the next edit is quiet)', edit(write(join(bare, 'src', 'bad2.js'), BAD)), 'allow')
  expect('no eslint setup above the file → skipped', edit(write(join(root, 'loose', 'bad.js'), BAD)), 'allow')
  rmSync(root, { recursive: true, force: true })
}

function testHandoffCheck() {
  console.log('handoff-check — every hand-off uses the card')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-handoff-'))
  const say = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
  const tool = (name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } })
  const result = { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } }
  const prompt = text => ({ type: 'user', message: { content: text } })
  let n = 0
  const stop = (entries, extra = {}) => {
    const path = join(root, `t${n++}.jsonl`)
    writeFileSync(path, entries.map(e => JSON.stringify(e)).join('\n'))
    const last = [...entries].reverse().find(e => e.type === 'assistant' && e.message.content[0].type === 'text')
    const session = extra.session_id || `hand${n}`
    const note = join(process.env.BMUZ_CTX_DIR, `${session}.wording-slips`)
    rmSync(note, { force: true })
    const out = runHook('handoff-check.mjs', { hook_event_name: 'Stop', transcript_path: path, session_id: session, stop_hook_active: false, last_assistant_message: last?.message.content[0].text, ...extra })
    // a wording slip isn't sent back (2026-11-06): it's let through and noted for Claude's next turn (SM5)
    if (out.result === 'allow' && existsSync(note)) return { result: 'noted', message: readFileSync(note, 'utf8') }
    return out
  }
  const card = [
    '## F73 Standard hand-off card — ready for you to check',
    '**Done:** built the hook + template (new code), 9 tests',
    "**You'll see:** every hand-off looks like this; nothing else changes",
    '**Try it:** nothing to try: it shows up at the next hand-off',
    '**Proof:** test-hooks 9/9',
    '**Your to-dos:** none',
    '**Questions:** none',
    '**Next:** `/develop` — continues F67, the lesson audit',
  ].join('\n')
  const work = [prompt('go'), tool('Edit', { file_path: 'a.ts' }), result]
  expect('question only, no work → no card needed', stop([prompt('what does 1 do?'), say('It stops three git commands.')]), 'allow')
  // F213 (2026-11-09): in a BMUZ engine project the engine writes the card; this check stands aside, so nothing lands under it
  const engineProj = join(root, 'engine-proj')
  mkdirSync(engineProj, { recursive: true })
  writeFileSync(join(engineProj, 'bmuz.json'), '{"pipeline":"hello"}')
  expect('a BMUZ engine project (bmuz.json) → the engine owns the card, the check stands aside', stop([...work, say('no card at all')], { cwd: engineProj }), 'allow')
  // Muzzy 2026-11-04: "I don't want you making a decision with only half of a perspective" — Claude recommended
  // splitting BMUZ from the framework just because Muzzy raised it, and only weighed why they were together when asked
  const decide = 'should I open a new CLI and have it handle the BMUZ changes, while you take on the framework ones?'
  const halfLook = stop([prompt(decide), say('Yes — split them.\n\n**Questions:**\n1. Split them?\n   - Yes (my pick)\n   - No')])
  expect('a decision question + a pick with no Weighed block → sent back', halfLook, 'block')
  expect('…names the five things to weigh', { result: /Weighed/.test(halfLook.message) && /Why it's this way/.test(halfLook.message) && /Against my pick/.test(halfLook.message) ? 'ok' : 'no', message: halfLook.message }, 'ok')
  const weighed = '**Weighed:**\n- Why it\'s this way now: BMUZ-PLAN.md calls the framework "the bricks BMUZ lays down"\n- Long term: one plan keeps the checks\n- Standards: ADRs (big studios), a decision log (indie)\n- Your goals: one thing at a time (CLAUDE.md)\n- Against my pick: two sessions would be faster\n\n**Questions:**\n1. Keep one session?\n   - Yes (my pick)'
  expect('…with the Weighed block → allowed', stop([prompt(decide), say(weighed)]), 'allow')
  const noSource = stop([prompt(decide), say(weighed.replace('BMUZ-PLAN.md calls the framework "the bricks BMUZ lays down"', 'they were always together'))])
  expect('…but "why it\'s this way" with nothing checked (no file, commit or quote) → sent back', noSource, 'block')
  // its first real use: the Done section said "a short **Weighed:** block…" in a sentence, and the check read that
  expect('…"**Weighed:**" named in a sentence earlier, the real block later → allowed (the label starts its own line)', stop([prompt(decide), say(`**Done:** answers now carry a short **Weighed:** block.\n\n${weighed}`)]), 'allow')
  expect('a decision question answered with facts only (no pick) → allowed', stop([prompt(decide), say('They live in two folders: ~/.claude and dev/framework.')]), 'allow')
  expect('a pick after a plain request (not a decision question) → no Weighed needed', stop([prompt('list the framework tasks'), say('1. Next sprint?\n   - Small fixes (my pick)')]), 'allow')
  // F185: the source may sit on a sub-line of the "Why it's this way now" bullet, and a curly apostrophe counts
  expect('F185: Weighed "why" with its source on an indented sub-line → allowed (was sent back)', stop([prompt(decide), say(weighed.replace('BMUZ-PLAN.md calls the framework "the bricks BMUZ lays down"', 'they were put together on purpose\n  - checked BMUZ-PLAN.md: "the bricks BMUZ lays down"'))]), 'allow')
  expect('F185: …"Why it’s this way now" with a curly apostrophe → allowed', stop([prompt(decide), say(weighed.replace("Why it's this way now", 'Why it’s this way now'))]), 'allow')
  expect('F185: …a source only under "Long term" (not under the why) → still sent back', stop([prompt(decide), say(weighed.replace('BMUZ-PLAN.md calls the framework "the bricks BMUZ lays down"', 'they were always together').replace('one plan keeps the checks', 'one plan keeps the checks (BMUZ-PLAN.md)'))]), 'block')
  // F185 (HC1): "did work" = a real edit or a real commit
  expect('F185: only scratchpad / .scratch / memory files written → no card needed (was sent back)', stop([prompt('go'), tool('Write', { file_path: 'C:\\Users\\x\\AppData\\Local\\Temp\\claude\\p\\s\\scratchpad\\notes.md' }), result, tool('Write', { file_path: 'C:/Users/x/Documents/dev/.scratch/t/a.mjs' }), result, tool('Edit', { file_path: 'C:\\Users\\x\\.claude\\projects\\p\\memory\\a.md' }), result, say('Here is what I found.')]), 'allow')
  expect('F185: "commit" only inside a grep → no card needed (was sent back)', stop([prompt('go'), tool('Bash', { command: 'git log --oneline | grep commit; grep -rn "git commit" scripts' }), result, say('Here is what I found.')]), 'allow')
  expect('F185: a real git commit (even with no file edit) → card needed', stop([prompt('go'), tool('Bash', { command: 'cd ~/x && git add -A && git commit -m "fix"' }), result, say('Done! committed.')]), 'noted')
  expect('F185: a save (save.mjs commits) → card needed', stop([prompt('go'), tool('Bash', { command: 'node ~/.claude/config/bmuz/scripts/save.mjs "x"' }), result, say('Saved.')]), 'noted')
  expect('work + plain message → sent back', stop([...work, say('Done! I fixed it.')]), 'noted')
  expect('work + the card → allowed', stop([...work, say(card)]), 'allow')
  const at = (minutesFromNow) => new Date(Date.now() + minutesFromNow * 60_000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })
  const progress = (time) => `Waiting on the helper.\n\n\`████████░░ 80% · 4/5 steps · ~2 min left (waiting on helper) · posted ${time}\``
  // HC10 (2026-11-04): a waiting progress line needs a wake-up still running — a background command or a Monitor
  const bgStarted = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ubwake1', content: 'Command running in background with ID: bwake1. Output is being written to: x' }] } }
  // the call that started it — a wake-up counts only when it ends within 20 minutes (2026-11-08)
  const bgCall = (command) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'ubwake1', name: 'Bash', input: { command, run_in_background: true } }] } })
  const capped = bgCall('timeout 1200 bash -c "until false; do sleep 30; done"')
  const bgDone = prompt('<task-notification>\n<task-id>bwake1</task-id>\n<status>completed</status>\n</task-notification>')
  const monStarted = { type: 'user', message: { content: [{ type: 'tool_result', content: 'Monitor started (task mwake2, expires in 1200s)' }] } }
  expect('work + progress line with a wake-up running → allowed', stop([...work, capped, bgStarted, say(progress(at(0)))]), 'allow')
  expect('…a wake-up with no time limit (a 5-hour sleep) → sent back', stop([...work, bgCall('sleep 18000'), bgStarted, say(progress(at(0)))]), 'block')
  expect('…`timeout 2h` → sent back (over 20 minutes)', stop([...work, bgCall('timeout 2h npm run check:full'), bgStarted, say(progress(at(0)))]), 'block')
  expect('…`timeout 15m` → allowed', stop([...work, bgCall('timeout 15m bash -c "sleep 60"'), bgStarted, say(progress(at(0)))]), 'allow')
  expect('…a Monitor that runs an hour → sent back', stop([...work, { type: 'user', message: { content: [{ type: 'tool_result', content: 'Monitor started (task mlong, expires in 3600s)' }] } }, say(progress(at(0)))]), 'block')
  expect('…a Monitor whose notice says "expires in 20m" (Claude Code 2.1.33x) → allowed', stop([...work, { type: 'user', message: { content: [{ type: 'tool_result', content: 'Monitor started (task mmin, expires in 20m unless the source ends first; you get one notice at expiry)' }] } }, say(progress(at(0)))]), 'allow')
  expect('…a Monitor whose notice says "expires in 30m" → sent back', stop([...work, { type: 'user', message: { content: [{ type: 'tool_result', content: 'Monitor started (task mmin30, expires in 30m unless the source ends first)' }] } }, say(progress(at(0)))]), 'block')
  const asleep = stop([...work, say(progress(at(0)))])
  expect('a waiting progress line with nothing set to wake Claude → sent back', asleep, 'block')
  expect('…says to start a wake-up', { result: /wake-up/.test(asleep.message) ? 'ok' : 'no', message: asleep.message }, 'ok')
  expect('…its wake-up already finished → sent back', stop([...work, bgStarted, bgDone, say(progress(at(0)))]), 'block')
  expect('…a Monitor still running → allowed', stop([...work, monStarted, say(progress(at(0)))]), 'allow')
  expect('…a stopped wake-up → sent back', stop([...work, bgStarted, { type: 'user', message: { content: [{ type: 'tool_result', content: '{"message":"Successfully stopped task: bwake1 (x)"}' }] } }, say(progress(at(0)))]), 'block')
  expect('…Claude only SAYING "running in background with ID: x" → still sent back', stop([...work, say('Command running in background with ID: bfake'), say(progress(at(0)))]), 'block')
  // 2026-11-07 (framework sprint 66): the word "waiting" was the trigger — Claude's lines said "wakes me" / "I keep going",
  // the F210 helper hung, and main sat 5 h. Any hand-back saying work goes on by itself now needs Claude's OWN wake-up.
  expect('a progress line without the word "waiting", nothing set to wake Claude → sent back', stop([...work, say(`\`████████░░ 80% · 4/5 steps · ~2 min left · posted ${at(0)}\``)]), 'block')
  const goesOn = 'Progress — four helpers building.\n\n**Next:** nothing to type — I keep going: merge each one as it lands.'
  expect('"nothing to type — I keep going" with nothing set to wake Claude → sent back', stop([...work, say(goesOn)]), 'block')
  expect('…with a wake-up running → not sent back', { result: stop([...work, capped, bgStarted, say(goesOn)]).result !== 'block' ? 'ok' : 'no', message: '' }, 'ok')
  // framework sprint 48: guessed times (08:05 PM posted at 07:55 PM) — the posted time is the clock's
  const guessed = stop([...work, say(progress(at(-180)))])
  expect('a progress line posted 3 hours off the clock → sent back', guessed, 'block')
  expect('…says the real time and how to read it', { result: /but the clock says/.test(guessed.message) && /date/.test(guessed.message) ? 'ok' : 'no', message: guessed.message }, 'ok')
  const noNextCover = stop([...work, say(card.replace('`/develop` — continues F67, the lesson audit', '`/develop`'))])
  expect('card whose Next has no "— what it covers" → sent back', noNextCover, 'noted')
  const noLinks = stop([...work, say(card.replace('nothing to try: it shows up at the next hand-off', 'open the game'))])
  expect('Try it without links or "nothing to try" → sent back', noLinks, 'noted')
  expect('…and the message names what is missing', { result: /Try it/.test(noLinks.message) ? 'ok' : 'no', message: noLinks.message }, 'ok')
  // Questions holds only questions (Muzzy, 2026-10-23)
  const asking = (q) => stop([...work, say(card.replace('**Questions:** none', `**Questions:**\n${q}`))])
  expect('Questions: real questions (numbered, with options under one) → allowed', asking('1. **Ship it?** My pick: yes.\n2. Bubble colour — which?\n   - a) blue\n   - b) red'), 'allow')
  const info = asking('1. Ship it? My pick: yes.\n2. 3 yeses are waiting in the framework window.')
  expect('Questions: an item that is information, not a question → sent back', info, 'noted')
  expect('…names the item and where it goes', { result: /3 yeses/.test(info.message) && /Your to-dos/.test(info.message) ? 'ok' : 'no', message: info.message }, 'ok')
  expect('Questions: "none" → allowed', asking('none'), 'allow')
  expect('Questions: unnumbered bullets → sent back (Muzzy 2026-10-26: "always number your questions")', asking('- Ship it?\n- Which colour?'), 'noted')
  expect('Questions: one question, unnumbered → sent back too', asking('Ship it?'), 'noted')
  expect('a card with no Your to-dos → sent back', stop([...work, say(card.replace('**Your to-dos:** none\n', ''))]), 'noted')
  expect('a commit counts as work',stop([prompt('go'), tool('Bash', { command: 'git add -A && git commit -m x' }), result, say('committed')]), 'noted')
  expect('work in an EARLIER turn only → no card needed now', stop([...work, say(card), prompt('thanks, what next?'), say('F67.')]), 'allow')
  // F80: sent back until it's fixed (it used to give up after once), but never forever
  const loop = { session_id: 'loop', stop_hook_active: true }
  // (a substance problem — a waiting line with no wake-up — since wording slips aren't sent back any more, 2026-11-06)
  const asleepAgain = [...work, say(progress(at(0)))]
  expect('F80: still not fixed after being sent back → sent back again (2nd)', (stop(asleepAgain, { session_id: 'loop' }), stop(asleepAgain, loop)), 'block')
  expect('…3rd time', stop(asleepAgain, loop), 'block')
  expect('…then lets the turn end (no endless loop)', stop(asleepAgain, loop), 'allow')
  expect('…and the count starts over afterwards', stop(asleepAgain, { session_id: 'loop' }), 'block')
  // wording slips (2026-11-06: "why do I get double messages like this?"): let through once, noted for the next turn
  expect('no card at all after work → not sent back, noted for the next turn', stop([...work, say('Done!')]), 'noted')
  expect('…a wording slip WITH a substance problem → sent back, both named', { result: (() => { const both = stop([...work, say(progress(at(0)) + ' F151')]); return both.result === 'block' && /wake-up/.test(both.message) ? 'ok' : 'no' })(), message: '' }, 'ok')

  // F80: what the card promises is checked too
  const withLinks = (links) => card.replace('nothing to try: it shows up at the next hand-off', links)
  const deadLink = stop([...work, say(withLinks('PC http://localhost:1/ · phone http://192.168.1.250:1/'))])
  expect('F80: a local link under Try it that does not answer → sent back', deadLink, 'block')
  expect('…names the dead link and says to start the servers', { result: /localhost:1\//.test(deadLink.message) && /\/play/.test(deadLink.message) ? 'ok' : 'no', message: deadLink.message }, 'ok')
  const port = 47000 + Math.floor(Math.random() * 1000)
  const server = spawn('node', ['-e', `require('http').createServer((q, s) => s.end('ok')).listen(${port})`], { stdio: 'ignore' })
  for (let i = 0; i < 50 && spawnSync('node', ['-e', `fetch('http://localhost:${port}/').then(() => process.exit(0), () => process.exit(1))`]).status !== 0; i++);
  expect('…a link that answers → allowed', stop([...work, say(withLinks(`PC http://localhost:${port}/`))]), 'allow')
  expect('…a working link followed by a comma or a full stop → allowed (review: "…:47123," looked dead)', stop([...work, say(withLinks(`desktop http://localhost:${port}, phone http://localhost:${port}.`))]), 'allow')
  expect('…a live (https) link is not fetched → allowed', stop([...work, say(withLinks('LIVE https://example.invalid/game/'))]), 'allow')
  server.kill()
  const look = (extra = []) => [prompt('make the button blue'), tool('Edit', { file_path: join(root, 'src', 'ui', 'Hud.tsx') }), result, ...extra]
  const noShot = stop([...look(), say(card)])
  expect('F80: a src/**/*.tsx edit with no screenshot this turn → sent back', noShot, 'block')
  expect('…says to screenshot it, or write "no visual change"', { result: /screenshot/.test(noShot.message) && /no visual change/.test(noShot.message) ? 'ok' : 'no', message: noShot.message }, 'ok')
  expect('…a Playwright screenshot this turn → allowed', stop([...look([tool('mcp__plugin_playwright_playwright__browser_take_screenshot', {}), result]), say(card)]), 'allow')
  expect('…"no visual change" under Proof → allowed', stop([...look(), say(card.replace('test-hooks 9/9', 'test-hooks 9/9 · no visual change (a rename)'))]), 'allow')
  expect('…a .ts logic edit is not a visual change → allowed', stop([prompt('go'), tool('Edit', { file_path: join(root, 'src', 'rules.ts') }), result, say(card)]), 'allow')
  // the feel question for a built feature with a why: line
  const { root: gameRoot, repo: game } = makeRepo()
  mkdirSync(join(game, '.planning'))
  writeFileSync(join(game, '.planning', 'ROADMAP.md'), '# T — Roadmap\n## v0.1 — x ← current\n- 🔨 F08 🎮 Fan — must\n  why: fan layout → players scan the whole hand → Mastery\n')
  writeFileSync(join(game, '.planning', 'SPRINT.md'), '# Sprint 04 — fan\n## F08 🎮 Fan\n- [x] 🤖 1. a — src/a.ts\n- [x] 🤖 2. b — src/a.ts\n- [x] 🤖 3. c — src/a.ts\n- [ ] 🙋 4. Try it on the phone\n')
  const inGame = [prompt('go'), { ...tool('Edit', { file_path: join(game, '.planning', 'SPRINT.md') }), cwd: game }, result]
  const fanCard = card.replace('F73 Standard hand-off card', 'F08 — Fan') // (named: the turn worked in the game, so its feature names are checked — F210)
  const noFeel = stop([...inGame, say(fanCard)])
  expect('F80: F08 built + a why: line, card without the feel question → sent back', noFeel, 'block')
  expect('…quotes the why', { result: /Did <moment> feel like/.test(noFeel.message) && /Mastery/.test(noFeel.message) ? 'ok' : 'no', message: noFeel.message }, 'ok')
  expect('…with "Did … feel …?" → allowed', stop([...inGame, say(fanCard.replace('**Questions:** none', '**Questions:** 1. Did fanning 7 cards feel like holding a real hand?'))]), 'allow')
  expect('…a card about another feature (F08 not named) → allowed', stop([...inGame, say(card)]), 'allow')
  rmSync(gameRoot, { recursive: true, force: true })
  // the sprint report header
  const archive = [prompt('go'), tool('Bash', { command: 'node ~/.claude/config/bmuz/scripts/archive-sprint.mjs' }), result, tool('Edit', { file_path: 'a.ts' }), result]
  expect('F80: a sprint archived, report without "Sprint NN — <goal>" → sent back', stop([...archive, say(card)]), 'noted')
  expect('…with the header line → allowed', stop([...archive, say(card.replace('## F73', 'Sprint 04 — a fanned hand you can play from\n\n## F73'))]), 'allow')
  expect('F185: …the header after the turn\'s other news ("**Sprint 04: …**" a few lines down) → allowed (was sent back)', stop([...archive, say(card.replace('**Done:**', '**Sprint 04: a fanned hand you can play from**\n- F08: cards spread\n\n**Done:**'))]), 'allow')
  expect('F185: …"## Sprint 04 approved, archived — ready for you to check" → allowed', stop([...archive, say(card.replace('## F73 Standard hand-off card', '## Sprint 04 approved, archived'))]), 'allow')
  expect('F185: …a header only far below (line 16+) → sent back', stop([...archive, say(`${card}\n${'\n'.repeat(10)}Sprint 04 — a fanned hand`)]), 'noted')
  const noteOnly = [prompt('go'), tool('Bash', { command: "cat >> .planning/SPRINT.md <<'EOF'\n- Proposed: archive-sprint.mjs names the carry-over option\nEOF" }), result]
  expect('F80: text that merely NAMES archive-sprint.mjs (a Notes line) is not an archive → allowed (found in use)', stop([...noteOnly, say(card)]), 'allow')
  // never "your game"
  const { root: projRoot, repo: proj } = makeRepo() // "your game" counts in a game project only
  mkdirSync(join(proj, '.planning'))
  expect('F80: "your game" in any answer, in a game project → sent back', stop([prompt('how is it?'), say('Your game looks great on the phone.')], { cwd: proj }), 'noted')
  expect('…quoting the rule ("your game") → allowed', stop([prompt('what is the rule?'), say('Never say "your game" — it is his game.')], { cwd: proj }), 'allow')
  expect('…in backticks (`your game`) → allowed', stop([prompt('what is the rule?'), say('The check looks for `your game` in the card.')], { cwd: proj }), 'allow')
  expect('…outside a game project (PC help: "your game library in Steam") → allowed', stop([prompt('steam?'), say('Open your game library in Steam.')], { cwd: root }), 'allow')
  // a feature number always comes with its name (Muzzy, 2026-10-26)
  writeFileSync(join(proj, '.planning', 'ROADMAP.md'), '# G — Roadmap\n## v0.1 — Start  ← current\n- 🟢 F151 🧱 Turn-based starter — a tiny game with every module — should\n- ⏳ F65 🔧 Framework test game: the starters run every check — should · needs: F151\n')
  const ask = text => stop([prompt('what is left?'), say(text)], { cwd: proj })
  expect('names: a bare "F151" in an answer → sent back', ask('F151 is next, then F65.'), 'noted')
  expect('names: "F151 — Turn-based starter" → allowed', ask('F151 — Turn-based starter is next, then F65 – Framework test game.'), 'allow')
  expect('names: the roadmap way "F151 🧱 Turn-based starter" → allowed', ask('🟢 F151 🧱 Turn-based starter'), 'allow')
  expect('names: a range "F151–F65" → sent back', ask('F151–F65 are left.'), 'noted')
  expect('names: in `inline code` (a commit prefix) → allowed', ask('Commits start `F151: done`.'), 'allow')
  expect('names: an id the roadmap lacks ("press F12") → allowed', ask('Press F12 to open the console.'), 'allow')
  expect('names: a name starting with a digit ("F65 — 3D test game") → allowed (found in use: "F57 — 3D picker")', ask('F65 — 3D test game is next.'), 'allow')
  expect('names: a quoted example of the bare form ("never a bare "F151"") → allowed', ask('Say the name, never a bare "F151".'), 'allow')
  const said = ask('Next is F65.').message
  expect('names: the message suggests the roadmap name (old "Name: description" line)', { result: /F65 — Framework test game"/.test(said) ? 'allow' : 'block' }, 'allow')
  // F210: names come from the project the turn worked in, not the folder the chat started in (a framework-started chat
  // working in Glyphtender got the framework's names — ROADMAP Ideas 2026-11-02)
  const { root: homeRoot, repo: home } = makeRepo() // the session folder: another project with its own F151
  mkdirSync(join(home, '.planning'))
  writeFileSync(join(home, '.planning', 'ROADMAP.md'), '# H — Roadmap\n## v0.1 — Start  ← current\n- 🟢 F151 🔧 Session folder thing — x — should\n')
  const elsewhere = (tools, text, cwd = home) => stop([prompt('go'), ...tools.flatMap(t => [t, result]), say(text)], { cwd })
  const names = (got, want) => ({ result: new RegExp(want).test(got.message || '') ? 'ok' : 'no', message: got.message || '' })
  const editThere = tool('Edit', { file_path: join(proj, 'a.txt') })
  const bareThere = elsewhere([editThere], 'F151 is next.')
  expect('F210: edits in another repo → a bare id gets THAT repo\'s name', names(bareThere, 'Turn-based starter'), 'ok')
  expect('F210: …not the session folder\'s', names(bareThere, '^(?![\\s\\S]*Session folder thing)'), 'ok')
  expect('F210: …that repo\'s name given → allowed', elsewhere([editThere], card.replace('## F73 Standard hand-off card', '## F151 — Turn-based starter')), 'allow')
  const cdThere = tool('Bash', { command: `cd "${proj.split('\\').join('/')}" && npm test` })
  expect('F210: a `cd <repo>` in a shell command counts as working there', names(elsewhere([cdThere], 'F151 is next.'), 'Turn-based starter'), 'ok')
  expect('F210: a turn that touched no other repo → the session folder\'s roadmap', names(elsewhere([tool('Bash', { command: 'git status' })], 'F151 is next.'), 'Session folder thing'), 'ok')
  expect('F210: session folder not a project, work in one → checked there (was skipped)', names(elsewhere([editThere], 'F151 is next.', homeRoot), 'Turn-based starter'), 'ok')
  const twoRepos = [tool('Edit', { file_path: join(home, 'a.txt') }), editThere, tool('Write', { file_path: join(proj, 'b.txt') })]
  expect('F210: edits in two repos → the one with the most edits', names(elsewhere(twoRepos, 'F151 is next.'), 'Turn-based starter'), 'ok')
  // F210 review: the hook process started inside a repo (the suite run from the framework) read a bare "a.ts" there
  const fromRepo = join(root, `t${n++}.jsonl`)
  writeFileSync(fromRepo, [prompt('go'), tool('Edit', { file_path: 'a.ts' }), result, say(card.replace('F73', 'F151'))].map(e => JSON.stringify(e)).join('\n'))
  const run = spawnSync('node', [join(HOOKS, 'handoff-check.mjs')], { cwd: proj, input: JSON.stringify({ hook_event_name: 'Stop', transcript_path: fromRepo, session_id: 'f210-proc', stop_hook_active: false }), encoding: 'utf8', timeout: 600_000 })
  expect('F210: a relative path with no folder given is never read from the hook\'s own folder', { result: existsSync(join(CTX, 'f210-proc.wording-slips')) ? 'noted' : 'allow', message: run.stdout + run.stderr }, 'allow')
  rmSync(homeRoot, { recursive: true, force: true })
  rmSync(projRoot, { recursive: true, force: true })

  // F185: judgement rules that became hooks (audit 2026-11 §5)
  const idea = makeRepo()
  mkdirSync(join(idea.repo, '.planning'))
  const today = new Date().toLocaleDateString('en-CA')
  const roadmapWith = (line) => writeFileSync(join(idea.repo, '.planning', 'ROADMAP.md'), `# R\r\n## v1\r\n- 🔨 F01 🎮 A — a — must\r\n## Ideas\r\n${line}\r\n## Later\r\n- x\r\n`)
  const noted = 'Good thought. Noted in the roadmap’s Ideas.'
  roadmapWith('- 2026-01-01 — an old idea')
  expect('F185 HC11: "Noted in the roadmap\'s Ideas" but no line dated today under ## Ideas → sent back', stop([prompt('idea: cards could glow'), say(noted)], { cwd: idea.repo }), 'block')
  roadmapWith(`- 2026-01-01 — an old idea\r\n- ${today} — cards could glow`)
  expect('F185 HC11: …the dated line landed (CRLF file) → allowed', stop([prompt('idea: cards could glow'), say(noted)], { cwd: idea.repo }), 'allow')
  writeFileSync(join(idea.repo, '.planning', 'ROADMAP.md'), `# R\n## v1\n- ${today} — under the wrong heading\n## Ideas\n- 2026-01-01 — old\n`)
  expect('F185 HC11: …today\'s line under another heading (missed its spot) → sent back', stop([prompt('idea'), say(noted)], { cwd: idea.repo }), 'block')
  rmSync(idea.root, { recursive: true, force: true })
  const bulletQs = 'Two things to settle:\n- Should cards tilt on hover?\n- Is blue the right colour?'
  expect('F185 HC12: 2 bulleted questions outside a card → noted to number them next turn', stop([prompt('what next?'), say(bulletQs)]), 'noted')
  expect('F185 HC12: …numbered → allowed', stop([prompt('what next?'), say('Two things to settle:\n1. Should cards tilt on hover?\n2. Is blue the right colour?')]), 'allow')
  expect('F185 HC12: one bulleted question → allowed', stop([prompt('what next?'), say('One thing:\n- Should cards tilt on hover?')]), 'allow')
  expect('F185 HC12: bullets of facts that mention "?" mid-line → allowed', stop([prompt('what next?'), say('- the `?` key opens help\n- query strings like ?a=1 work')]), 'allow')
  expect('F185 HC12: questions inside a code block → allowed', stop([prompt('what next?'), say('```\n- a?\n- b?\n```')]), 'allow')
  const lessonFile = join(root, 'lessons.md'); writeFileSync(lessonFile, 'x\n')
  const lessonSaid = `Fixed. Lesson → \`${lessonFile.split('\\').join('/')}\`: always quote the tag.`
  utimesSync(lessonFile, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000))
  const stamped = (text) => ({ type: 'user', timestamp: new Date().toISOString(), message: { content: text } })
  expect('F185 HC13: "Lesson → <file>" but the file didn\'t change this turn → sent back', stop([stamped('go'), say(lessonSaid)]), 'block')
  const noLessonAsk = (got) => ({ result: /didn't change this turn/.test(got.message) ? 'asked' : 'ok', message: got.message }) // (the card rule speaks too: work was done)
  expect('F185 HC13: …the file was edited this turn → not asked', noLessonAsk(stop([stamped('go'), tool('Edit', { file_path: lessonFile }), result, say(lessonSaid)])), 'ok')
  expect('F185 HC13: "Lesson → guard-edits hook: …" with a guard-edits rule edited → not asked', noLessonAsk(stop([stamped('go'), tool('Edit', { file_path: 'C:/Users/x/.claude/config/bmuz/hooks/rules/guard-edits/GE3.heredoc-backslash.mjs' }), result, say('Lesson → guard-edits hook: quoted tags pass.')])), 'ok')
  expect('F185 HC13: …nothing of the hook touched → sent back', stop([stamped('go'), say('Lesson → guard-edits hook: quoted tags pass.')]), 'block')
  expect('F185 HC13: a lesson line that names no file → allowed (nothing to check)', stop([stamped('go'), say('Lesson → keep it short.')]), 'allow')
  const long = Array.from({ length: 95 }, (_, i) => `word${i}`).join(' ')
  const before = existsSync(process.env.BMUZ_FIRE_LOG) ? readFileSync(process.env.BMUZ_FIRE_LOG, 'utf8').split('\n').length : 0
  expect('F185 HC14: a 95-word paragraph → nothing said (log-only)', stop([prompt('explain'), say(long)]), 'allow')
  const logged = readFileSync(process.env.BMUZ_FIRE_LOG, 'utf8').split('\n').slice(before - 1).filter(Boolean).map(l => JSON.parse(l))
  expect('F185 HC14: …but logged (kind "log", rule HC14)', { result: logged.some(l => l.kind === 'log' && l.rule === 'HC14') ? 'ok' : 'no', message: JSON.stringify(logged.slice(-2)) }, 'ok')
  expect('F185 HC14: a long bulleted list → not logged', (() => { const n = readFileSync(process.env.BMUZ_FIRE_LOG, 'utf8').length; stop([prompt('explain'), say(long.split(' ').map(w => `- ${w}`).join('\n'))]); return { result: readFileSync(process.env.BMUZ_FIRE_LOG, 'utf8').length === n ? 'ok' : 'no', message: '' } })(), 'ok')
  rmSync(root, { recursive: true, force: true })
}

function testPlanLint() {
  console.log('plan-lint — plan files stay well-formed')
  const { root, repo } = makeRepo()
  const plan = join(repo, '.planning')
  mkdirSync(plan)
  const roadmap = [
    '# Test — Roadmap', '## v0.1 — First ← current', 'Goal: something',
    '- ✅ F01 🧱 Base — must', '- 🔨 F02 🎮 Cards — must · needs: F01', '- 🟢 F03 ✨ Wiggle — could · needs: F01, fw F27',
    '```mermaid', 'flowchart LR', '  F01[F01 Base] --> F02[F02 Cards]', '  F01 --> F03[F03 Wiggle]', '```', '',
  ].join('\n')
  const sprint = [
    '# Sprint 01 — cards', '## F02 🎮 Cards', 'Done when: x',
    '- [x] 🤖 1. Layout — src/a.ts', '- [ ] 🤖 2. Hover — src/b.ts', '- [ ] 🙋 3. Look at it', '',
  ].join('\n')
  const bugs = [
    '# Test — Bugs', 'Open: 1 (P0 0 · P1 1 · P2 0 · P3 0)', '## Open', '### B002 · P1 · open · found 2026-10-18', 'Broken',
    '## Fixed (newest first)', '### B001 · P1 · verified 2026-10-17 · Guarded by: tests/a.test.ts', 'Was broken', '',
  ].join('\n')
  const state = ['# State', '## ▶ RESUME HERE', 'Doing F02.', '## Where we are', 'Stage: develop', '## Log', '- 2026-10-18 start', ''].join('\n')
  const files = { 'ROADMAP.md': roadmap, 'SPRINT.md': sprint, 'BUGS.md': bugs, 'STATE.md': state }
  for (const [name, text] of Object.entries(files)) writeFileSync(join(plan, name), text)
  writeFileSync(join(repo, '.gitignore'), '.planning/ppp.html\n')
  mkdirSync(join(repo, 'src')); writeFileSync(join(repo, 'src', 'a.ts'), 'export {}\n') // the sprint's tasks name real files
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'plan')
  const edit = (name, text) => { writeFileSync(join(plan, name), text); return runHook('plan-lint.mjs', { cwd: repo, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(plan, name) } }) }
  const says = (got, re) => ({ result: re.test(got.message) ? 'ok' : 'no', message: got.message })
  // F185: the two-file rules (PL2, PL4, PL5, PL6, the graph PL14) run once at the end of the turn (stop-plan-check PL32)
  let turnN = 0
  const atTurnEnd = (name) => {
    const path = join(repo, '..', `plan-turn-${turnN++}.jsonl`)
    const entries = [{ type: 'user', timestamp: new Date().toISOString(), message: { content: 'go' } }, { type: 'assistant', cwd: repo, message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: join(plan, name) } }] } }]
    writeFileSync(path, entries.map(e => JSON.stringify(e)).join('\n'))
    return runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', cwd: repo, transcript_path: path, session_id: `pl-${turnN}`, stop_hook_active: false })
  }
  // an edit, then that turn's end: told if either says something
  const editAndEnd = (name, text) => {
    const now = edit(name, text)
    const end = atTurnEnd(name)
    return { result: [now.result, end.result].includes('block') ? 'block' : 'allow', message: `${now.message}\n${end.message}`, now, end }
  }

  expect('well-formed files → quiet', edit('ROADMAP.md', roadmap), 'allow')
  expect('F185: …and at the end of the turn too', atTurnEnd('ROADMAP.md'), 'allow')
  expect('…and the planner page was rebuilt', { result: existsSync(join(plan, 'ppp.html')) ? 'ok' : 'no', message: 'no ppp.html' }, 'ok')
  const unknown = editAndEnd('ROADMAP.md', roadmap.replace('needs: F01, fw F27', 'needs: F09'))
  expect('needs a feature that does not exist → told', unknown, 'block')
  expect('…names it', says(unknown, /F03 needs F09/), 'ok')
  expect('F185: …said at the end of the turn, not after the edit (a two-file rule)', { result: unknown.now.result === 'allow' && unknown.end.result === 'block' && /F03 needs F09/.test(unknown.end.message) ? 'ok' : 'no', message: unknown.message }, 'ok')
  expect('ready before what it needs is done → told', editAndEnd('ROADMAP.md', roadmap.replace('- ✅ F01', '- 🔨 F01')), 'block')
  expect('graph arrow without the needs line → told', editAndEnd('ROADMAP.md', roadmap.replace('- 🔨 F02 🎮 Cards — must · needs: F01', '- 🔨 F02 🎮 Cards — must')), 'block')
  expect('duplicate ID → told', edit('ROADMAP.md', roadmap.replace('F03 ✨ Wiggle', 'F02 ✨ Wiggle')), 'block')
  expect('"needs:" hidden by a later " — " → told', edit('ROADMAP.md', roadmap.replace('needs: F01, fw F27', 'needs: F01, fw F27 · built — big')), 'block')
  expect('labelled dotted arrow "-.working.->" is read', editAndEnd('ROADMAP.md', roadmap.replace('F01 --> F03[F03 Wiggle]', 'F01 -.working.-> F03[F03 Wiggle]')), 'allow')
  edit('ROADMAP.md', roadmap)
  expect('sprint feature with 2 tasks → told', edit('SPRINT.md', sprint.replace('- [ ] 🙋 3. Look at it\n', '')), 'block')
  expect('task with no owner → told', edit('SPRINT.md', sprint.replace('🤖 2. Hover', 'Hover')), 'block')
  expect('sprint feature not 🔨 in ROADMAP → told', editAndEnd('SPRINT.md', sprint.replace('## F02', '## F03').replace('Cards', 'Wiggle')), 'block')
  expect('sub-task "3b." is fine', edit('SPRINT.md', sprint + '- [ ] 🤖 3b. Extra\n'), 'allow')
  expect('tasks under "## Extras" (not a feature) → told (found in a real try)', edit('SPRINT.md', sprint + '## Extras\n- [x] 🤖 4. blue button\n'), 'block')
  expect('F87 follow-up: tasks under "## Carried to sprint 05 — … (F09)" → quiet (they move on with it)', edit('SPRINT.md', sprint + '## Carried to sprint 05 — Card hover (F09): not approved yet\n- [ ] 🤖 1. hover lifts the card\n'), 'allow')
  edit('SPRINT.md', sprint)
  const count = edit('BUGS.md', bugs.replace('Open: 1 (P0 0 · P1 1', 'Open: 2 (P0 1 · P1 1'))
  expect('wrong "Open:" count → told', count, 'block')
  expect('…with the right count', says(count, /1 \(P0 0 · P1 1 · P2 0 · P3 0\)/), 'ok')
  expect('fixed bug left under Open → told', edit('BUGS.md', bugs.replace('B002 · P1 · open', 'B002 · P1 · fixed 2026-10-18')), 'block')
  expect('fixed P1 without "Guarded by:" → told', edit('BUGS.md', bugs.replace(' · Guarded by: tests/a.test.ts', '')), 'block')
  edit('BUGS.md', bugs)
  expect('STATE over 120 lines → told', edit('STATE.md', state + 'x\n'.repeat(130)), 'block')
  // F117: a Log over 10 entries is trimmed by the hook — the oldest (bottom) go to the top of archive/log.md
  const archiveFile = join(plan, 'archive', 'log.md')
  const readPlan = (name) => readFileSync(join(plan, name), 'utf8')
  const withLog = (n, eol = '\n') => ['# State', '## ▶ RESUME HERE', 'Doing F02.', '## Where we are', 'Stage: develop', '## Log',
    ...Array.from({ length: n }, (_, i) => `- 2026-10-${String(30 - i).padStart(2, '0')} — entry ${i + 1}`), '## Key facts', '- fact', ''].join(eol)
  const eleven = edit('STATE.md', withLog(11))
  expect('F117: Log of 11 → trimmed, not refused', eleven, 'allow')
  expect('…says so in one line ("Moved 1 old Log line(s) to archive/log.md")', says(eleven, /Moved 1 old Log line\(s\) to archive\/log\.md/), 'ok')
  expect('…STATE keeps the newest 10, every other byte the same', { result: readPlan('STATE.md') === withLog(10) ? 'ok' : 'no', message: readPlan('STATE.md') }, 'ok')
  const madeArchive = existsSync(archiveFile) ? readFileSync(archiveFile, 'utf8') : ''
  expect('…a missing archive is created with its header, the moved line on top', { result: madeArchive === '# Log archive (newest first)\n- 2026-10-20 — entry 11\n' ? 'ok' : 'no', message: madeArchive }, 'ok')
  writeFileSync(archiveFile, '# Log archive (newest first)\n- 2026-10-01 — older\n')
  const thirteen = edit('STATE.md', withLog(13))
  expect('F117: Log of 13 → 3 moved', says(thirteen, /Moved 3 old Log line\(s\)/), 'ok')
  expect('…to the top of the archive, newest first, header kept', { result: readFileSync(archiveFile, 'utf8') === '# Log archive (newest first)\n- 2026-10-20 — entry 11\n- 2026-10-19 — entry 12\n- 2026-10-18 — entry 13\n- 2026-10-01 — older\n' ? 'ok' : 'no', message: readFileSync(archiveFile, 'utf8') }, 'ok')
  const archived = readFileSync(archiveFile, 'utf8')
  edit('STATE.md', withLog(13))
  expect('…the same lines again (run twice) → not added to the archive twice', { result: readFileSync(archiveFile, 'utf8') === archived && readPlan('STATE.md') === withLog(10) ? 'ok' : 'no', message: readFileSync(archiveFile, 'utf8') }, 'ok')
  writeFileSync(archiveFile, '# Log archive (newest first)\r\n- 2026-10-01 — older\r\n')
  edit('STATE.md', withLog(12, '\r\n'))
  expect('F117: CRLF STATE stays CRLF, trimmed to 10', { result: readPlan('STATE.md') === withLog(10, '\r\n') ? 'ok' : 'no', message: JSON.stringify(readPlan('STATE.md')) }, 'ok')
  expect('…a CRLF archive gets CRLF lines', { result: readFileSync(archiveFile, 'utf8') === '# Log archive (newest first)\r\n- 2026-10-20 — entry 11\r\n- 2026-10-19 — entry 12\r\n- 2026-10-01 — older\r\n' ? 'ok' : 'no', message: JSON.stringify(readFileSync(archiveFile, 'utf8')) }, 'ok')
  rmSync(archiveFile)
  edit('STATE.md', withLog(11, '\r\n'))
  expect('…a new archive next to a CRLF STATE is CRLF too', { result: readFileSync(archiveFile, 'utf8') === '# Log archive (newest first)\r\n- 2026-10-20 — entry 11\r\n' ? 'ok' : 'no', message: JSON.stringify(readFileSync(archiveFile, 'utf8')) }, 'ok')
  const archiveBefore = readFileSync(archiveFile, 'utf8')
  const ten = edit('STATE.md', withLog(10))
  expect('F117: Log of 10 → untouched, quiet', { result: ten.result === 'allow' && !ten.message && readPlan('STATE.md') === withLog(10) && readFileSync(archiveFile, 'utf8') === archiveBefore ? 'ok' : 'no', message: ten.message }, 'ok')
  writeFileSync(join(plan, 'STATE.md'), withLog(11))
  edit('ROADMAP.md', roadmap)
  expect('…an edit of another plan file leaves STATE alone', { result: readPlan('STATE.md') === withLog(11) ? 'ok' : 'no', message: readPlan('STATE.md') }, 'ok')
  const both = edit('STATE.md', withLog(12).replace('Doing F02.', 'line\n'.repeat(14)))
  expect('…trimmed AND another problem → told about the problem, the move named too', { result: both.result === 'block' && /RESUME HERE is/.test(both.message) && /Moved 2 old Log line/.test(both.message) ? 'ok' : 'no', message: both.message }, 'ok')
  // F117 review: real archives without the standard header (glyphtender's starts straight with entries; roll-better's has an intro line)
  writeFileSync(archiveFile, '- 2026-10-01 — older\n- 2026-09-30 — oldest\n')
  edit('STATE.md', withLog(12))
  expect('F117: an archive with no header → the moved lines go above its newest entry, not under it', { result: readFileSync(archiveFile, 'utf8') === '- 2026-10-20 — entry 11\n- 2026-10-19 — entry 12\n- 2026-10-01 — older\n- 2026-09-30 — oldest\n' ? 'ok' : 'no', message: JSON.stringify(readFileSync(archiveFile, 'utf8')) }, 'ok')
  edit('STATE.md', withLog(11))
  expect('…and its first line counts for "already archived" (not added twice)', { result: readFileSync(archiveFile, 'utf8').split('entry 11').length === 2 ? 'ok' : 'no', message: JSON.stringify(readFileSync(archiveFile, 'utf8')) }, 'ok')
  writeFileSync(archiveFile, '# Game — Older log entries\nNewest first. Moved out of STATE.md.\n\n- 2026-10-01 — older\n')
  edit('STATE.md', withLog(11))
  expect('…an archive with a header + intro line keeps both on top', { result: readFileSync(archiveFile, 'utf8') === '# Game — Older log entries\nNewest first. Moved out of STATE.md.\n\n- 2026-10-20 — entry 11\n- 2026-10-01 — older\n' ? 'ok' : 'no', message: JSON.stringify(readFileSync(archiveFile, 'utf8')) }, 'ok')
  writeFileSync(archiveFile, '# Log archive (newest first)')
  edit('STATE.md', withLog(11))
  expect('…a header-only archive with no final line break gets the line below it', { result: readFileSync(archiveFile, 'utf8') === '# Log archive (newest first)\n- 2026-10-20 — entry 11\n' ? 'ok' : 'no', message: JSON.stringify(readFileSync(archiveFile, 'utf8')) }, 'ok')
  rmSync(join(plan, 'archive'), { recursive: true, force: true })
  expect('RESUME HERE appended, not replaced → told', edit('STATE.md', state.replace('Doing F02.', 'line\n'.repeat(14))), 'block')
  // F185 (PL8 caps): session start prints RESUME HERE every session
  const wordyResume = edit('STATE.md', state.replace('Doing F02.', `Doing F02. ${'x'.repeat(1600)}`))
  expect('F185: RESUME HERE over ~1,500 characters → told', says(wordyResume, /RESUME HERE is \d+ characters/), 'ok')
  expect('F185: a long "Reviewed through:" line (over ~400) → told, history to archive/log.md', says(edit('STATE.md', state.replace('Doing F02.', `Doing F02.\nReviewed through: abc1234 ${'· before: x '.repeat(50)}`)), /Reviewed through:" line is \d+ characters.*archive\/log\.md/), 'ok')
  expect('F185: …a short one (the latest commit + what was checked) → quiet, and it isn\'t counted in RESUME HERE\'s size', edit('STATE.md', state.replace('Doing F02.', `Doing F02. ${'x'.repeat(1300)}\nReviewed through: abc1234 (sprint 4, checked: tests 9/9)`)), 'allow')
  edit('STATE.md', state)
  // PL33 (2026-12-06): SPRINT.md is read whole by /sprint and /develop
  expect('PL33: SPRINT.md over ~200 KB → told to close the sprint or archive the notes', says(edit('SPRINT.md', `${sprint}Notes: ${'x'.repeat(200001)}\n`), /SPRINT\.md is \d+ KB.*archive/), 'ok')
  expect('PL33: …a normal one → quiet', edit('SPRINT.md', sprint), 'allow')
  // F80: the checks that used to be "remember to…"
  const add = (line) => roadmap.replace('```mermaid', `${line}\n\`\`\`mermaid`)
  const ready = editAndEnd('ROADMAP.md', add('- ⏳ F04 🎮 Pile — must · needs: F01'))
  expect('F80: ⏳ waiting but everything it needs is ✅ → told to set it 🟢 (ready rule)', ready, 'block')
  expect('…names it', says(ready, /F04 is ⏳ waiting/), 'ok')
  expect('…unless the line says what else it waits for ("· waits: art")', editAndEnd('ROADMAP.md', add('- ⏳ F04 🎮 Pile — discards go here — must · needs: F01 · waits: art')), 'allow')
  expect('…a plain note ("· gap rank 1") doesn\'t hide it (framework F82–F84 were missed this way)', says(editAndEnd('ROADMAP.md', add('- ⏳ F04 🎮 Pile — discards go here — must · needs: F01 · gap rank 1')), /F04 is ⏳ waiting/), 'ok')
  expect('…a note that says when it waits ("· when a 3D game needs it") still does', editAndEnd('ROADMAP.md', add('- ⏳ F04 🎮 Pile — discards go here — must · needs: F01 · when a 3D game needs it')), 'allow')
  expect('⏳ whose need is still 🔨 → quiet', editAndEnd('ROADMAP.md', add('- ⏳ F04 🎮 Pile — discards go here — must · needs: F02')), 'allow')
  expect('🟢 with a soft ~need that is only 🔨 (not 🎛️ yet) → told', says(editAndEnd('ROADMAP.md', add('- 🟢 F05 ✨ Glow — cards shine when picked — could · needs: ~F02')), /F05 is .*needs F02/), 'ok')
  expect('…the ~need 🎛️ tuning → quiet', editAndEnd('ROADMAP.md', add('- 🟢 F05 ✨ Glow — cards shine when picked — could · needs: ~F02').replace('- 🔨 F02', '- 🎛️ F02')), 'allow')
  expect('a feature with no type → told', edit('ROADMAP.md', add('- ⏳ F06 Thing — a thing — must · needs: F02')), 'block')
  expect('a feature with no scope → told', edit('ROADMAP.md', add('- ⏳ F06 🎮 Thing — a thing — needs: F02')), 'block')
  expect('a ❓ decision needs no scope → quiet', edit('ROADMAP.md', add('- ⏳ F06 ❓ Which board? — pick the board size — needs: F02')), 'allow')
  // every open feature: "F## <type> Name — short description" (Muzzy, 2026-10-26)
  expect('names: a new open feature with only a name → told', says(edit('ROADMAP.md', add('- ⏳ F07 🎮 Pile — must · needs: F01 · waits: art')), /F07: write it/), 'ok')
  expect('names: "Name: description" (the old shape) → told', says(edit('ROADMAP.md', add('- ⏳ F07 🎮 Discard pile: where cards go — must · needs: F01 · waits: art')), /F07: write it/), 'ok')
  expect('names: "Name — description" → quiet', edit('ROADMAP.md', add('- ⏳ F07 🎮 Discard pile — where cards go — must · needs: F01 · waits: art')), 'allow')
  expect('names: a finished line keeps its old shape → quiet', edit('ROADMAP.md', add('- ✅ F07 🎮 Discard pile — must')), 'allow')
  // a released milestone holds only finished work (framework 2026-10-26: 8 parked features hid in released milestones)
  expect('an open feature inside a released milestone → told "move it to Later"', says(edit('ROADMAP.md', roadmap.replace('← current', '✅ released 2026-10-20 (v0.1.0)').replace('- 🟢 F03 ✨ Wiggle — could', '- 💤 F03 ✨ Wiggle — cards wiggle when picked — could')), /F03 — Wiggle is still .* inside a released milestone \(v0\.1 — First\)/), 'ok')
  edit('ROADMAP.md', roadmap)
  const badPath = edit('SPRINT.md', sprint + '- [ ] 🤖 4. Deep — src/nowhere/deep/x.ts\n')
  expect('F80: a task naming a file whose folder does not exist → told ("tasks name real files")', badPath, 'block')
  expect('…names the path', says(badPath, /src\/nowhere\/deep\/x\.ts/), 'ok')
  expect('a task naming a NEW file in a real folder → quiet', edit('SPRINT.md', sprint + '- [ ] 🤖 4. New — src/new.ts, content/\n'), 'allow')
  expect('"(tuning)" / "answered 2026-10-19 (…)" are not paths → quiet', edit('SPRINT.md', sprint + '- [ ] 🤖 4. Tune it (tuning)\n- [x] 🙋 5. Read it — answered 2026-10-19 (research/x.md §8: fine)\n'), 'allow')
  const bugMissing = edit('SPRINT.md', sprint.replace('# Sprint 01 — cards', '# Sprint 02 — hover'))
  expect('F80: a new sprint that does not name an open P1 (B002) → told', bugMissing, 'block')
  expect('…names the bug', says(bugMissing, /P1 B002/), 'ok')
  expect('…named in a task or a Notes line → quiet', edit('SPRINT.md', sprint.replace('# Sprint 01 — cards', '# Sprint 02 — hover') + '## Notes\n- B002 waits for the art pass\n'), 'allow')
  edit('SPRINT.md', sprint)
  expect('F80: a "### B…" header the reader can\'t parse → told', edit('BUGS.md', bugs.replace('## Fixed', '### B003 - P2 - open\nx\n## Fixed')), 'block')
  expect('F80: "Guarded by:" a test file that does not exist → told', edit('BUGS.md', bugs.replace('tests/a.test.ts', 'tests/gone.test.ts')), 'block')
  mkdirSync(join(repo, 'tests'), { recursive: true }); writeFileSync(join(repo, 'tests', 'real.test.ts'), 'x')
  expect('…a real one (with "(what it checks)" after it) → quiet', edit('BUGS.md', bugs.replace('tests/a.test.ts', 'tests/real.test.ts ("B001: x", 3 sizes) + e2e')), 'allow')
  edit('BUGS.md', bugs)
  writeFileSync(join(plan, 'NOTES.md'), 'side doc\n')
  const stray = edit('STATE.md', state)
  expect('F80: a stray file in .planning/ → told on any plan edit', stray, 'block')
  expect('…names it', says(stray, /\.planning\/NOTES\.md/), 'ok')
  rmSync(join(plan, 'NOTES.md'))
  expect('…gone → quiet (ppp.html, gitignored, never counts)', edit('STATE.md', state), 'allow')
  // a problem already in the last commit doesn't nag every edit
  const longResume = state.replace('Doing F02.', 'line\n'.repeat(14))
  writeFileSync(join(plan, 'STATE.md'), longResume); sh(repo, 'commit', '-qam', 'long resume')
  expect('old problem (already committed) → quiet', edit('STATE.md', longResume + '\n'), 'allow')
  expect('other files (not plan files) → ignored', runHook('plan-lint.mjs', { tool_name: 'Edit', tool_input: { file_path: join(repo, 'a.txt') } }), 'allow')
  writeFileSync(join(plan, 'STATE.md'), longResume + '- old\n'.repeat(11)) // (written without the hook)
  const cli = spawnSync('node', [join(HOOKS, 'plan-lint.mjs'), repo], { encoding: 'utf8' })
  expect('command mode lists every problem (exit 1)', { result: cli.status === 1 && /Log has 12/.test(cli.stdout) && /RESUME HERE is/.test(cli.stdout) ? 'ok' : 'no', message: cli.stdout }, 'ok')
  expect('F117: …and only reports — the Log isn\'t trimmed by the command', { result: readPlan('STATE.md') === longResume + '- old\n'.repeat(11) && !existsSync(archiveFile) ? 'ok' : 'no', message: readPlan('STATE.md') }, 'ok')
  rmSync(root, { recursive: true, force: true })
}

function testSessionMoments() {
  console.log('session-moments — /save at the right moments')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-ctx-'))
  process.env.BMUZ_CTX_DIR = root
  const prompt = (text, session = 's1') => runHook('session-moments.mjs', { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: text })
  const commit = (session = 's1') => runHook('session-moments.mjs', { hook_event_name: 'PostToolUse', session_id: session, tool_name: 'Bash', tool_input: { command: 'git add -A && git commit -m x' } })
  const told = (got, re) => ({ result: re.test(got.message) ? 'told' : 'quiet', message: got.message })
  const ctx = (pct, session = 's1') => writeFileSync(join(root, `${session}.txt`), `${pct} ${session} 2026-10-18T22:00:00\n`)
  expect('"going to bed" → /save', told(prompt("ok I'm going to bed"), /\/save/), 'told')
  expect('"switching to the laptop" → /save', told(prompt('switching to the laptop now'), /\/save/), 'told')
  expect('normal message → quiet', told(prompt('make the cards bigger'), /\/save/), 'quiet')
  // SM5 (2026-11-06): a wording slip handoff-check let through reaches Claude with Muzzy's next message, once
  writeFileSync(join(root, 'slip.wording-slips'), 'Your last hand-off slipped on wording: name F190.')
  expect('SM5: a wording note waiting → Muzzy\'s next message carries it', told(prompt('ok', 'slip'), /slipped on wording/), 'told')
  expect('…only once (the note is used up)', told(prompt('ok', 'slip'), /slipped on wording/), 'quiet')
  writeFileSync(join(root, 'slip2.wording-slips'), 'Your last hand-off slipped on wording: name F190.')
  expect('…a helper\'s report isn\'t the next message (note kept)', (prompt('<agent-message from="x">done</agent-message>', 'slip2'), existsSync(join(root, 'slip2.wording-slips')) ? { result: 'kept', message: '' } : { result: 'gone', message: '' }), 'kept')
  // a decision question → the brief for weighing it, before Claude answers (Muzzy 2026-11-04)
  expect('"should I split them?" → the decision brief', told(prompt('should I open a new CLI and have it handle the BMUZ changes?'), /decision/i), 'told')
  expect('…"is it better to…" too', told(prompt('is it better to keep them together or separate?'), /Why it's this way/), 'told')
  expect('a plain request → no decision brief', told(prompt('make the cards bigger'), /decision/i), 'quiet')
  expect("a helper's report saying \"going to bed\" → quiet (it's not Muzzy)", told(prompt('<agent-message from="x">done — going to bed</agent-message>'), /\/save/), 'quiet')
  // F185: sessions compact at ~60 % on the status line (the 80 / 90 levels never fired) → checkpoints at 45 / 55
  ctx(40)
  expect('context 40% → quiet', told(prompt('go'), /Context is/), 'quiet')
  ctx(46)
  expect('F185: context 46% → checkpoint (was 80 %)', told(prompt('go'), /Context is 46%/), 'told')
  expect('…said once, not every message', told(prompt('go'), /Context is/), 'quiet')
  ctx(56)
  expect('F185: context 56% after a commit (autonomous) → said again at 55 (was 90 %)', told(commit(), /Context is 56%/), 'told')
  ctx(20); prompt('go'); ctx(50)
  expect('after a compact (20%) it counts again', told(prompt('go'), /Context is 50%/), 'told')
  ctx(95, 's2')
  expect("another session's context doesn't count here", told(prompt('go', 's3'), /Context is/), 'quiet')
  expect('a command that is not a commit → quiet', told(runHook('session-moments.mjs', { hook_event_name: 'PostToolUse', session_id: 's2', tool_name: 'Bash', tool_input: { command: 'ls' } }), /Context/), 'quiet')
  ctx(92, 's4')
  expect('F80: a save (its commit happens inside save.mjs) counts as a commit', told(runHook('session-moments.mjs', { hook_event_name: 'PostToolUse', session_id: 's4', tool_name: 'Bash', tool_input: { command: 'node ~/.claude/config/bmuz/scripts/save.mjs "F80: x"' } }), /Context is 92%/), 'told')

  // F185: report-only mode (SM4 sets it from Muzzy's words, guard-edits GE10 holds it until his next message)
  const game = join(root, 'game'); mkdirSync(game)
  const pre = (tool, toolInput, session = 'r1') => runHook('guard-edits.mjs', { hook_event_name: 'PreToolUse', session_id: session, cwd: game, tool_name: tool, tool_input: toolInput })
  const report = (text) => told(prompt(text, 'r1'), /Report-only turn/)
  expect('F185: "can you assess what\'s wrong with the lobby?" → report-only', report('can you assess what\'s wrong with the lobby?'), 'told')
  expect('F185: …an Edit in the game → refused', pre('Edit', { file_path: join(game, 'src', 'a.ts') }), 'deny')
  expect('F185: …git commit → refused', pre('Bash', { command: 'git add -A && git commit -m "fix"' }), 'deny')
  expect('F185: …git push / npm run deploy / save.mjs → refused', ['git push', 'npm run deploy', 'node ~/.claude/config/bmuz/scripts/save.mjs "x"'].every(c => pre('Bash', { command: c }).result === 'deny') ? { result: 'deny', message: '' } : { result: 'allow', message: 'one went through' }, 'deny')
  expect('F185: …sed -i on a game file → refused', pre('Bash', { command: "sed -i 's/a/b/' src/a.ts" }), 'deny')
  expect('F185: …reading, grepping, running tests → allowed', pre('Bash', { command: 'git status && grep -rn lobby src; npm test > out.txt 2>&1' }), 'allow')
  expect('F185: …notes in the scratchpad / .scratch → allowed', pre('Write', { file_path: 'C:/Users/x/AppData/Local/Temp/claude/p/s/scratchpad/notes.md' }), 'allow')
  expect('F185: …another session isn\'t affected', pre('Edit', { file_path: join(game, 'src', 'a.ts') }, 'r2'), 'allow')
  expect('F185: Muzzy\'s next message "ok fix it" → the mode ends, the Edit goes through', (prompt('ok, fix it', 'r1'), pre('Edit', { file_path: join(game, 'src', 'a.ts') })), 'allow')
  for (const ask of ['analyze why the build is slow', 'tell me what\'s going on with the save button', 'what do you think of the new colours?', 'just report, don\'t change anything']) {
    expect(`F185: "${ask}" → report-only`, report(ask), 'told')
  }
  for (const go of [`You are building F185. ${'Read the audit and assess each rule. '.repeat(20)}`, 'ok. lets go with your recco. analyze the old upgrades first', 'go', 'fix the lobby bug', 'analyze the crash and fix it', 'make the cards bigger', 'what do you think? go ahead and build it', 'can you review the PR', '<agent-message from="x">analyze done</agent-message>', '<command-message>develop</command-message> <command-name>/develop</command-name>']) {
    expect(`F185: "${go.slice(0, 50)}" → not report-only (normal work goes on)`, report(go), 'quiet')
  }
  prompt('go', 'r1')
  process.env.BMUZ_CTX_DIR = CTX
  rmSync(root, { recursive: true, force: true })
}

function testStopPlanCheck() {
  console.log('stop-plan-check — the plan keeps up with the work')
  const { root, repo } = makeRepo()
  mkdirSync(join(repo, '.planning'))
  const sprint = '# Sprint 01 — x\n## F02 🎮 Cards\n- [x] 🤖 1. a\n- [ ] 🤖 2. b\n- [ ] 🤖 3. c\n'
  writeFileSync(join(repo, '.planning', 'SPRINT.md'), sprint)
  // (dated a minute ago: since F185 a SPRINT.md committed during the turn counts as touched — this one is from before it)
  sh(repo, 'add', '-A'); execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'sprint'], { env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() - 60_000).toISOString() } })
  let n = 0
  const startedAt = new Date(Date.now() - 2000).toISOString()
  const prompt = { type: 'user', timestamp: startedAt, message: { content: 'make the button blue' } }
  const tool = (name, input) => ({ type: 'assistant', cwd: repo, message: { content: [{ type: 'tool_use', name, input }] } })
  const stop = (tools, extra = {}) => {
    const path = join(root, `t${n++}.jsonl`)
    writeFileSync(path, [prompt, ...tools].map(e => JSON.stringify(e)).join('\n'))
    // (F185: SP2 asks only at a hand-off card — so each turn here ends with one unless a test says otherwise)
    return runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', transcript_path: path, session_id: `plan${n}`, stop_hook_active: false, last_assistant_message: '## x — ready for you to check\n**Done:** x\n**Next:** `/develop` — y', ...extra })
  }
  // F185 (Muzzy 2026-11-04): only a commit naming a sprint feature (F02 here) needs a SPRINT line
  const commitCmd = tool('Bash', { command: 'git add -A && git commit -m "F02: blue button"' })
  commitFile(repo, 'src/button.ts', 'export const blue = 1\n', 'blue button')
  expect('code committed naming sprint feature F02, SPRINT.md untouched → sent back', stop([commitCmd]), 'block')
  expect('F185: a commit naming no feature (a tiny fix) → allowed (was sent back)', stop([tool('Bash', { command: 'git commit -am "blue button"' })]), 'allow')
  const doneTurn = stop([tool('Bash', { command: 'git commit -am "F02: done"' })])
  expect('F185: "F02: done" → no SPRINT-line ask (its tasks are ticked already)', { result: /wasn't touched/.test(doneTurn.message) ? 'asked' : 'ok', message: doneTurn.message }, 'ok')
  expect('F185: a commit naming a feature that isn\'t in the sprint (F99) → allowed', stop([tool('Bash', { command: 'git commit -am "F99: blue button"' })]), 'allow')
  expect('…unless SPRINT.md was edited this turn', stop([commitCmd, tool('Edit', { file_path: join(repo, '.planning', 'SPRINT.md') })]), 'allow')
  const stuck = { session_id: 'stuck', stop_hook_active: true }
  expect('F80: still not fixed after being sent back → sent back again', (stop([commitCmd], { session_id: 'stuck' }), stop([commitCmd], stuck)), 'block')
  expect('…3rd time', stop([commitCmd], stuck), 'block')
  expect('…then lets the turn end (no endless loop)', stop([commitCmd], stuck), 'allow')
  expect('no commit this turn → allowed', stop([tool('Edit', { file_path: join(repo, 'src', 'button.ts') })]), 'allow')
  writeFileSync(join(repo, '.planning', 'SPRINT.md'), sprint.replace(/- \[ \]/g, '- [x]'))
  expect('sprint finished (all ticked) → allowed', stop([commitCmd]), 'allow')
  writeFileSync(join(repo, '.planning', 'SPRINT.md'), sprint)
  const later = makeRepo() // a turn that only committed plan files
  mkdirSync(join(later.repo, '.planning')); writeFileSync(join(later.repo, '.planning', 'SPRINT.md'), sprint)
  // the setup commits are seconds old, so this turn "starts" 5 s from now and the save commit is dated 10 s from now
  writeFileSync(join(later.repo, '.planning', 'STATE.md'), 'saved\n'); sh(later.repo, 'add', '-A')
  execFileSync('git', ['-C', later.repo, 'commit', '-q', '-m', 'save'], { env: { ...process.env, GIT_COMMITTER_DATE: new Date(Date.now() + 10_000).toISOString() } })
  const planOnly = join(root, 'plan.jsonl')
  writeFileSync(planOnly, [{ ...prompt, timestamp: new Date(Date.now() + 5_000).toISOString() }, { ...commitCmd, cwd: later.repo }].map(e => JSON.stringify(e)).join('\n'))
  expect('only plan files committed (/save) → allowed', runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', transcript_path: planOnly }), 'allow')
  rmSync(later.root, { recursive: true, force: true })
  // (last of the SP1 tests: this commit stays "in the turn")
  writeFileSync(join(repo, '.planning', 'SPRINT.md'), sprint.replace('- [ ] 🤖 3. c', '- [ ] 🤖 3. c\n- [x] 🤖 4. blue button'))
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'merge helper') // a helper's merge carried the SPRINT line
  expect('F185: SPRINT.md in a commit this turn (a helper\'s merge) → counts as touched, allowed', stop([commitCmd]), 'allow')

  // planner page: rebuilt by plan-lint, must be republished
  writeFileSync(join(repo, '.planning', 'STATE.md'), '## ▶ RESUME HERE\nx\n**Planner (PPP):** https://claude.ai/artifact/abc123 (pilot)\n')
  const gitDir = sh(repo, 'rev-parse', '--absolute-git-dir')
  writeFileSync(join(gitDir, 'bmuz-ppp-rebuilt'), 'now')
  const editSprint = tool('Edit', { file_path: join(repo, '.planning', 'SPRINT.md') })
  const progressLine = '`█████░░░░░ 50% · 2/4 tasks · ~10 min left (waiting on a helper) · posted 10:44 PM`'
  expect('F185: planner rebuilt, a progress-line turn (mid-run) → not asked yet (was sent back every tick)', stop([editSprint], { last_assistant_message: progressLine }), 'allow')
  const notPublished = stop([editSprint])
  expect('planner rebuilt, not republished, the turn ends with the hand-off card → sent back', notPublished, 'block')
  expect('…with the link', { result: /artifact\/abc123/.test(notPublished.message) ? 'ok' : 'no', message: notPublished.message }, 'ok')
  expect('republished this turn → allowed', stop([editSprint, tool('Artifact', { file_path: join(repo, '.planning', 'ppp.html'), url: 'https://claude.ai/artifact/abc123' })]), 'allow')
  expect('next turn, nothing rebuilt since → allowed', stop([editSprint]), 'allow')
  // the claude-artifacts server's publish_files counts as a republish too (Goops 2026-10-29, Glyphtender 2026-10-30)
  utimesSync(join(gitDir, 'bmuz-ppp-published'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000)) // rebuilt after the last publish
  expect('rebuilt again, not republished → sent back', stop([editSprint]), 'block')
  utimesSync(join(gitDir, 'bmuz-ppp-published'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  const publishFiles = (path) => tool('mcp__claude-artifacts__publish_files', { slug: 'c6424984', base_version: '1', files: [{ as: 'index.html', path }] })
  expect('…a publish_files of a copy elsewhere → still sent back', stop([editSprint, publishFiles(join(repo, 'copy.html'))]), 'block')
  utimesSync(join(gitDir, 'bmuz-ppp-published'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  expect('…republished with publish_files (index.html = .planning/ppp.html) → allowed', stop([editSprint, publishFiles(join(repo, '.planning', 'ppp.html'))]), 'allow')
  // F172: a chat opened in another project can only send a scratchpad copy — the same bytes as the project's
  // ppp.html count as its publish, from any folder (Glyphtender v0.13/v0.14 /deliver, sent back 3+ times)
  const page = '<!DOCTYPE html><title>planner</title>'
  writeFileSync(join(repo, '.planning', 'ppp.html'), page)
  const scratch = mkdtempSync(join(tmpdir(), 'ppp-scratch-'))
  writeFileSync(join(scratch, 'ppp.html'), page)
  writeFileSync(join(scratch, 'old.html'), page + '<!-- before the last rebuild -->')
  utimesSync(join(gitDir, 'bmuz-ppp-published'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  expect('F172: publish_files of a scratchpad copy with the same bytes → allowed', stop([editSprint, publishFiles(join(scratch, 'ppp.html'))]), 'allow')
  utimesSync(join(gitDir, 'bmuz-ppp-published'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  expect('F172: …a copy made before the last rebuild (other bytes) → sent back', stop([editSprint, publishFiles(join(scratch, 'old.html'))]), 'block')
  utimesSync(join(gitDir, 'bmuz-ppp-published'), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  expect('F172: publish_version with the page as content → allowed', stop([editSprint, tool('mcp__claude-artifacts__publish_version', { slug: 'c6424984', base_version: '1', content: page })]), 'allow')
  rmSync(scratch, { recursive: true, force: true })

  // F74: a milestone needs a look-back, and every look-back item a real home
  const tagMilestone = tool('Bash', { command: 'git tag v0.9.0 && git push --tags' })
  expect('milestone tagged (v0.9.0) without a look-back → sent back', stop([tagMilestone]), 'block')
  expect('an update (v0.9.3) needs no look-back', stop([tool('Bash', { command: 'git tag v0.9.3' })]), 'allow')
  expect('deleting a tag (git tag -d v0.9.0) is not a release', stop([tool('Bash', { command: 'git tag -d v0.9.0' })]), 'allow')
  expect('"Release v0.9.0" commit counts as a milestone too', stop([tool('Bash', { command: 'git commit -m "Release v0.9.0: hooks"' })]), 'block')
  const lookback = join(repo, '.planning', 'archive', 'lookbacks', 'v0.9.md')
  mkdirSync(dirname(lookback), { recursive: true })
  const good = '# Look-back — test v0.9\n## Went wrong\n- chained commands slipped past → hook: .planning/SPRINT.md (stand-in path)\n- laptop clock was off → nothing (a one-off)\n'
  writeFileSync(lookback, good)
  const wroteLookback = tool('Write', { file_path: lookback })
  expect('milestone + a look-back whose homes exist → allowed', stop([tagMilestone, wroteLookback]), 'allow')
  writeFileSync(lookback, good + '- tests were slow → script: scripts/nope.mjs (made up)\n')
  const missing = stop([tagMilestone, wroteLookback])
  expect('an item whose home file does not exist → sent back', missing, 'block')
  expect('…names it', { result: /scripts\/nope\.mjs/.test(missing.message) ? 'ok' : 'no', message: missing.message }, 'ok')
  writeFileSync(lookback, good + '- forgot to save → maybe later\n')
  expect('an item with no "→ home:" → sent back', stop([wroteLookback]), 'block')
  writeFileSync(lookback, good + '- a fluke → nothing\n')
  expect('"→ nothing" without a reason → sent back', stop([wroteLookback]), 'block')
  writeFileSync(lookback, good + '- forgot the phone test → checklist: .planning/SPRINT.md (added a line)\n')
  expect('F80: "→ checklist" without its kind (② / ③) → sent back', stop([wroteLookback]), 'block')
  writeFileSync(lookback, good + '- forgot the phone test → checklist: .planning/SPRINT.md (③ only Muzzy can judge it on his phone)\n')
  expect('…with "(③ why)" → allowed', stop([wroteLookback]), 'allow')
  writeFileSync(lookback, good + '- hooks file → hook: ~/.claude/settings.json (wired)\n')
  expect('a ~/ home path is read from the home folder', stop([wroteLookback]), 'allow')
  expect('look-back written in an earlier turn → milestone allowed', stop([tagMilestone]), 'allow')
  writeFileSync(join(gitDir, 'bmuz-ppp-rebuilt'), 'later')
  expect('only ROADMAP edited, planner rebuilt, not republished → sent back (review)', stop([tool('Edit', { file_path: join(repo, '.planning', 'ROADMAP.md') })]), 'block')
  rmSync(root, { recursive: true, force: true })

  // F80 — in a fresh project (no look-back yet, no planner page)
  const fresh = makeRepo()
  const r = fresh.repo
  mkdirSync(join(r, '.planning'))
  writeFileSync(join(r, '.planning', 'ROADMAP.md'), '# T — Roadmap\n## v0.1 — Cards ← current\n- 🔨 F02 🎮 Cards — must · needs: — · sprint 1\n')
  writeFileSync(join(r, '.planning', 'SPRINT.md'), sprint)
  sh(r, 'add', '-A'); sh(r, 'commit', '-q', '-m', 'plan'); sh(r, 'push', '-q')
  const turnStart = new Date(Date.now() + 1000).toISOString() // this turn begins after the setup
  const inFresh = (tools, session) => {
    const path = join(fresh.root, `f${n++}.jsonl`)
    writeFileSync(path, [{ ...prompt, timestamp: turnStart }, ...tools.map(t => ({ ...t, cwd: r }))].map(e => JSON.stringify(e)).join('\n'))
    return runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', transcript_path: path, session_id: session || `fresh${n}` })
  }
  const releaseCmd = tool('Bash', { command: 'node ~/.claude/config/bmuz/scripts/release.mjs milestone "Cards"' })
  const tagAt = (name, when) => execFileSync('git', ['-C', r, 'tag', '-a', name, '-m', name], { env: { ...process.env, GIT_COMMITTER_DATE: when.toISOString() } })
  tagAt('v0.0.0', new Date(Date.now() - 86_400_000)) // a milestone from yesterday
  expect('F80: release.mjs ran but made no new milestone tag (an old one exists) → no look-back needed', inFresh([releaseCmd]), 'allow')
  tagAt('v0.1.0', new Date(Date.now() + 2000)) // made by release.mjs inside its own process, this turn
  expect('F80: release.mjs made a milestone tag (v0.1.0) this turn, no look-back → sent back (audit: it never fired)', inFresh([releaseCmd]), 'block')
  tagAt('v0.1.1', new Date(Date.now() + 2000))
  sh(r, 'tag', '-d', 'v0.1.0')
  expect('…an update tag (v0.1.1) needs no look-back', inFresh([releaseCmd]), 'allow')
  // an approved feature that isn't saved
  commitFile(r, 'src/cards.ts', 'export const cards = 1\n', 'F02: done')
  const doneCmd = tool('Bash', { command: 'git add -A && git commit -m "F02: done"' })
  const tick = tool('Edit', { file_path: join(r, '.planning', 'SPRINT.md') })
  const unsaved = inFresh([doneCmd, tick])
  expect('F80: `F02: done` committed, not pushed → sent back to /save', unsaved, 'block')
  expect('…says /save', { result: /\/save/.test(unsaved.message) ? 'ok' : 'no', message: unsaved.message }, 'ok')
  sh(r, 'push', '-q')
  expect('…pushed (/save ran) → allowed', inFresh([doneCmd, tick]), 'allow')
  // the sprint's features are all ✅ but SPRINT.md is still there
  writeFileSync(join(r, '.planning', 'ROADMAP.md'), '# T — Roadmap\n## v0.1 — Cards ← current\n- ✅ F02 🎮 Cards — must · needs: — · sprint 1\n')
  const finished = inFresh([tool('Edit', { file_path: join(r, '.planning', 'ROADMAP.md') })])
  expect('F80: every sprint feature ✅ in ROADMAP, sprint not archived → sent back', finished, 'block')
  expect('…names archive-sprint.mjs', { result: /archive-sprint\.mjs/.test(finished.message) ? 'ok' : 'no', message: finished.message }, 'ok')
  expect('review: no Retro yet → the step is to ASK Muzzy the 3-line retro (archive-sprint would refuse)', { result: /ask Muzzy the 3-line retro/.test(finished.message) ? 'ok' : 'no', message: finished.message }, 'ok')
  const asking = join(fresh.root, 'asking.jsonl')
  writeFileSync(asking, [{ ...prompt, timestamp: turnStart }, { ...tool('Edit', { file_path: join(r, '.planning', 'ROADMAP.md') }), cwd: r }, { type: 'assistant', message: { content: [{ type: 'text', text: 'Sprint done. Before I archive it — your retro: what went well, what went wrong, one thing to change?' }] } }].map(e => JSON.stringify(e)).join('\n'))
  expect('review: …a turn that ends by asking for the retro → allowed (waiting on Muzzy, not bounced)', runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', transcript_path: asking, session_id: 'asking' }), 'allow')
  writeFileSync(join(r, '.planning', 'SPRINT.md'), readFileSync(join(r, '.planning', 'SPRINT.md'), 'utf8') + '\n## Retro\n- **went well:** quick\n- **went wrong:** nothing\n- **change:** smaller sprints\n')
  expect('…retro written (Obsidian style: "## Retro", bold labels) → "archive it"', { result: /archive it/.test(inFresh([tool('Edit', { file_path: join(r, '.planning', 'ROADMAP.md') })]).message) ? 'ok' : 'no', message: '' }, 'ok')
  writeFileSync(join(r, '.planning', 'BUGS.md'), '# T — Bugs\nOpen: 1 (P0 0 · P1 1 · P2 0 · P3 0)\n## Open\n### B004 · P1 · open · found 2026-10-19\nx\n')
  const withBugs = inFresh([tool('Edit', { file_path: join(r, '.planning', 'ROADMAP.md') })])
  expect('F80: …with an open P1 → the message offers the /bug sweep with the counts', { result: /1 P1/.test(withBugs.message) && /\/bug sweep/.test(withBugs.message) ? 'ok' : 'no', message: withBugs.message }, 'ok')
  rmSync(join(r, '.planning', 'SPRINT.md'))
  expect('…archived (no SPRINT.md) → allowed', inFresh([tool('Edit', { file_path: join(r, '.planning', 'ROADMAP.md') })]), 'allow')
  // F80: a new data file under content/ is listed in the TDD
  writeFileSync(join(r, '.planning', 'TDD.md'), '# TDD\n## 3. Data files\n- `content/tuning/` — every tuning knob\n')
  mkdirSync(join(r, 'content', 'tuning'), { recursive: true }); mkdirSync(join(r, 'content', 'lessons'), { recursive: true })
  sh(r, 'add', '-A'); sh(r, 'commit', '-q', '-m', 'tdd'); sh(r, 'push', '-q')
  writeFileSync(join(r, 'content', 'lessons', 'visor.json'), '{}\n')
  const writeLesson = tool('Write', { file_path: join(r, 'content', 'lessons', 'visor.json') })
  const unlisted = inFresh([writeLesson])
  expect('F80: a new content/lessons/visor.json the TDD does not mention → sent back', unlisted, 'block')
  expect('…names the file and the TDD', { result: /content\/lessons\/visor\.json/.test(unlisted.message) && /TDD/.test(unlisted.message) ? 'ok' : 'no', message: unlisted.message }, 'ok')
  // review: an untracked draft from BEFORE this turn (Muzzy still writing it) doesn't send every turn back
  const laterTurn = join(fresh.root, 'later-turn.jsonl')
  writeFileSync(laterTurn, [{ ...prompt, timestamp: new Date(Date.now() + 60_000).toISOString() }, { ...tool('Edit', { file_path: join(r, '.planning', 'ROADMAP.md') }), cwd: r }].map(e => JSON.stringify(e)).join('\n'))
  expect('review: an untracked content/ file made before this turn → allowed', runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', transcript_path: laterTurn, session_id: 'draft' }), 'allow')
  writeFileSync(join(r, 'content', 'tuning', 'speed.json'), '{}\n')
  rmSync(join(r, 'content', 'lessons'), { recursive: true })
  expect('…a new file in a folder the TDD already lists (content/tuning/) → allowed', inFresh([tool('Write', { file_path: join(r, 'content', 'tuning', 'speed.json') })]), 'allow')
  rmSync(join(r, 'content', 'tuning', 'speed.json'))
  // F80: a changed sketch goes out with the planner
  writeFileSync(join(r, '.planning', 'STATE.md'), '## ▶ RESUME HERE\nx\n**Planner (PPP):** https://claude.ai/artifact/fff111\n')
  sh(r, 'add', '-A'); sh(r, 'commit', '-q', '-m', 'state'); sh(r, 'push', '-q')
  // F80: a release this turn (v0.1.1 was tagged above, "this turn") needs a live check on record
  const noLive = inFresh([releaseCmd])
  expect('F80: a release tag made this turn, no .planning/live-pass → sent back to live-check.mjs', noLive, 'block')
  expect('…names live-check.mjs and the tag', { result: /live-check\.mjs/.test(noLive.message) && /v0\.1\.1/.test(noLive.message) ? 'ok' : 'no', message: noLive.message }, 'ok')
  writeFileSync(join(r, '.planning', 'live-pass'), 'abc123\nv0.1.0 https://x.github.io/t/\n2026-10-19T10:00:00Z\n')
  expect('…a live-pass for an OLDER tag → still sent back', inFresh([releaseCmd]), 'block')
  writeFileSync(join(r, '.planning', 'live-pass'), 'abc123\nv0.1.1 skipped — Release: none (library)\n2026-10-19T10:00:00Z\n')
  expect('…a live-pass naming the new tag (a recorded skip counts) → allowed', inFresh([releaseCmd]), 'allow')
  writeFileSync(join(r, '.planning', 'live-pass'), 'abc123\nv0.1.1 https://x.github.io/t/\n2026-10-19T10:00:00Z\nconsole: smoke:live\n')
  expect('…a real live pass for it → allowed', inFresh([releaseCmd]), 'allow')
  // F173 — Release waits on Muzzy's deploy: tagged here but not pushed yet, and the hand-back names the deploy Muzzy
  // runs → it waits on him, not sent back (Glyphtender v0.13.0 looped 6 turns); once pushed, the live check is due
  const saying = (tools, text) => {
    const path = join(fresh.root, `f${n++}.jsonl`)
    writeFileSync(path, [{ ...prompt, timestamp: turnStart }, ...tools.map(t => ({ ...t, cwd: r }))].map(e => JSON.stringify(e)).join('\n'))
    return runHook('stop-plan-check.mjs', { hook_event_name: 'Stop', transcript_path: path, session_id: `say${n}`, last_assistant_message: text })
  }
  writeFileSync(join(r, 'notes.txt'), 'v0.1.2\n'); sh(r, 'add', '-A'); sh(r, 'commit', '-q', '-m', 'Release v0.1.2')
  tagAt('v0.1.2', new Date(Date.now() + 2000))
  const waiting = '**Your to-dos**\n1. Deploy the online server — paste: `! cd ~/Documents/dev/games/t && npm run party:deploy`'
  expect('F173: tagged, not pushed, hand-back names Muzzy\'s deploy → allowed (waits on him)', saying([releaseCmd], waiting), 'allow')
  const quiet = saying([releaseCmd], 'Released v0.1.2.')
  expect('F173: tagged, not pushed, nothing said about what it waits on → sent back', quiet, 'block')
  expect('F173: …told to push (or say what it waits on)', { result: /push/i.test(quiet.message) ? 'ok' : 'no', message: quiet.message }, 'ok')
  sh(r, 'push', '-q')
  expect('F173: pushed, still no live check → sent back even when the deploy is named', saying([releaseCmd], waiting), 'block')
  writeFileSync(join(r, '.planning', 'live-pass'), 'abc123\nv0.1.2 https://x.github.io/t/\n2026-10-19T10:00:00Z\n')
  const sketch = join(r, '.planning', 'research', 'sketches', 'goo.html')
  const editSketch = tool('Write', { file_path: sketch })
  const sketchUnsent = inFresh([editSketch])
  expect('F80: a sketch written, planner not republished with it → sent back', sketchUnsent, 'block')
  expect('…shows the files entry to send', { result: /"sketches\/goo\.html": "\.planning\/research\/sketches\/goo\.html"/.test(sketchUnsent.message) ? 'ok' : 'no', message: sketchUnsent.message }, 'ok')
  const ppp = (files) => tool('Artifact', { file_path: join(r, '.planning', 'ppp.html'), url: 'https://claude.ai/artifact/fff111', ...(files ? { files } : {}) })
  expect('…republished WITHOUT the sketch in files → still sent back', inFresh([editSketch, ppp()]), 'block')
  expect('…republished with it → allowed', inFresh([editSketch, ppp({ 'sketches/goo.html': '.planning/research/sketches/goo.html' })]), 'allow')
  rmSync(fresh.root, { recursive: true, force: true })
}

// F78: no secret in a commit; ask before checkout / restore throws uncommitted changes away
function testGuardGitSafety() {
  console.log('guard-git — safety guards (F78)')
  const { root, repo } = makeRepo()
  const g = cmd => runHook('guard-git.mjs', bash(repo, cmd))
  sh(repo, 'checkout', '-q', 'dev/open')
  writeFileSync(join(repo, '.env'), 'SECRET=1\n')
  expect('`git add -A && git commit` with an unignored .env → blocked', g('git add -A && git commit -m "wip"'), 'deny')
  expect('`git add .env && git commit` → blocked', g('git add .env && git commit -m "wip"'), 'deny')
  expect('a commit that leaves the .env out (nothing added) → allowed', g('git commit -m "wip"'), 'allow')
  rmSync(join(repo, '.env'))
  writeFileSync(join(repo, '.env.example'), 'SECRET=\n')
  expect('.env.example → allowed', g('git add -A && git commit -m "example"'), 'allow')
  rmSync(join(repo, '.env.example'))
  // F238 fix pass: the shared list (lib NEVER_COMMIT) — any *.example / .sample / .template passes, any case
  writeFileSync(join(repo, '.env.production.example'), 'SECRET=\n')
  expect('F238: .env.production.example → allowed (was refused)', g('git add -A && git commit -m "example"'), 'allow')
  rmSync(join(repo, '.env.production.example'))
  writeFileSync(join(repo, 'id_rsa'), 'x\n')
  expect('F238: an id_rsa key → blocked', g('git add -A && git commit -m "wip"'), 'deny')
  rmSync(join(repo, 'id_rsa'))
  // Security pass 2026-12-07: GG6 also reads what's INSIDE the files — a key pasted into code is as bad as a .env.
  // Fake keys are built from pieces so this file never holds one whole (GitHub push protection would flag it).
  const leaks = [
    ['an AWS key', 'AKIA' + 'Q7'.repeat(8)],
    ['a GitHub token', 'ghp' + '_' + 'a1B2'.repeat(9)],
    ['a Stripe live key', 'sk' + '_live_' + 'x9Y8'.repeat(6)],
    ['a Google API key', 'AIza' + 'Sy' + 'b3C4d5'.repeat(6).slice(0, 33)],
    ['an Anthropic key', 'sk-' + 'ant-' + 'api03-' + 'z8W7'.repeat(8)],
    ['a private key block', '-----BEGIN ' + 'PRIVATE KEY-----'],
  ]
  for (const [what, key] of leaks) {
    writeFileSync(join(repo, 'config.ts'), `export const KEY = '${key}'\n`)
    const r = g('git add -A && git commit -m "wip"')
    expect(`content scan: ${what} inside a code file → blocked`, r, 'deny')
    rmSync(join(repo, 'config.ts'))
  }
  writeFileSync(join(repo, 'config.ts'), "export const HOST = 'my-game.example.workers.dev'\nconst sk_live = 'not a key'\n")
  expect('content scan: ordinary code → allowed', g('git add -A && git commit -m "wip"'), 'allow')
  rmSync(join(repo, 'config.ts'))
  mkdirSync(join(repo, 'tests'), { recursive: true })
  writeFileSync(join(repo, 'tests', 'scan.test.mjs'), `const fake = '${'AKIA' + 'Q7'.repeat(8)}'\n`)
  expect('content scan: a fake key in a test file → allowed (tests need them)', g('git add -A && git commit -m "wip"'), 'allow')
  rmSync(join(repo, 'tests'), { recursive: true })
  mkdirSync(join(repo, '.playwright-mcp')); writeFileSync(join(repo, '.playwright-mcp', 'shot.png'), 'x')
  const pw = g('git add -A && git commit -m "wip"')
  expect('.playwright-mcp/ leftovers in the commit → blocked', pw, 'deny')
  expect('…says what and why in plain words', { result: /\.playwright-mcp\/shot\.png/.test(pw.message) && /never go into git/.test(pw.message) ? 'ok' : 'no', message: pw.message }, 'ok')
  expect('`git add .playwright-mcp && git commit` (the folder named) → blocked', g('git add .playwright-mcp && git commit -m "wip"'), 'deny')
  rmSync(join(repo, '.playwright-mcp'), { recursive: true })
  writeFileSync(join(repo, 'server.pem'), 'key')
  expect('a key file (*.pem) → blocked (PowerShell)', runHook('guard-git.mjs', pwsh(repo, 'git add -A; git commit -m "k"')), 'deny')
  rmSync(join(repo, 'server.pem'))
  mkdirSync(join(repo, 'config')); writeFileSync(join(repo, 'config', 'credentials.json'), '{}')
  expect('credentials.json in a subfolder → blocked', g('git add -A && git commit -m "y"'), 'deny')
  rmSync(join(repo, 'config'), { recursive: true })

  // refuse throwing uncommitted changes away, naming the stash that keeps a copy — a refusal, not a question, so an
  // unattended run never stops on a prompt (Muzzy 2026-10-27)
  writeFileSync(join(repo, 'a.txt'), 'edited, never committed\n')
  const co = g('git checkout -- a.txt')
  expect('`git checkout -- a.txt` over an uncommitted edit → refused (not a question)', co, 'deny')
  expect('…names the file, what is lost, and the stash to use instead', { result: /a\.txt/.test(co.message) && /for good/.test(co.message) && /git stash push -m "<why>" -- a\.txt/.test(co.message) ? 'ok' : 'no', message: co.message }, 'ok')
  expect('the stash it names → allowed (keeps a copy)', g('git stash push -m "undo the plant" -- a.txt'), 'allow')
  expect('`git checkout .` → refused', g('git checkout .'), 'deny')
  expect('`git checkout a.txt` (a file, not a branch) → refused', g('git checkout a.txt'), 'deny')
  expect('`git checkout main -- a.txt` → refused', g('git checkout main -- a.txt'), 'deny')
  expect('`git restore a.txt` → refused', g('git restore a.txt'), 'deny')
  expect('`git restore .` (PowerShell) → refused', runHook('guard-git.mjs', pwsh(repo, 'git restore .')), 'deny')
  expect('`git checkout -f main` → refused', g('git checkout -f main'), 'deny')
  expect('bare `git checkout -f` (no branch) → refused (review)', g('git checkout -f'), 'deny')
  expect('bare `git checkout --force` → refused (review)', g('git checkout --force'), 'deny')
  expect('`git restore --staged a.txt` (only unstages) → allowed', g('git restore --staged a.txt'), 'allow')
  expect('a plain branch switch `git checkout main` → allowed', g('git checkout main'), 'allow')
  expect('`git checkout -b dev/new` → allowed', g('git checkout -b dev/new'), 'allow')
  expect('`git checkout -- c.txt` (no uncommitted changes there) → allowed', g('git checkout -- c.txt'), 'allow')
  expect('a discard + a force-push later on the same line → refused', g('git checkout -- a.txt && git push -f'), 'deny')
  // GG16: worktrees share one stash list (B003 fixer 2026-12-01, F241 builder 2026-12-05)
  expect('GG16: one worktree, bare `git stash list` → allowed', g('git stash list'), 'allow')
  sh(repo, 'worktree', 'add', '-q', '-b', 'gg16-helper', join(repo, '..', `gg16-wt-${process.pid}`))
  expect('GG16: two worktrees, bare `git stash` → refused', g('git stash'), 'deny')
  expect('GG16: two worktrees, `git stash pop` → refused', g('git stash pop'), 'deny')
  expect('GG16: two worktrees, `git stash push -u` with no message → refused', g('git stash push -u'), 'deny')
  expect('GG16: two worktrees, `git stash push -u -m "f241-tag"` → allowed', g('git stash push -u -m "f241-tag"'), 'allow')
  expect('GG16: two worktrees, `git stash list` / `apply <id>` → allowed', g('git stash list && git stash apply abc123'), 'allow')
  sh(repo, 'worktree', 'remove', '--force', join(repo, '..', `gg16-wt-${process.pid}`))
  sh(repo, 'add', 'a.txt')
  expect('staged edit, `git checkout -- a.txt` (copies the staged version back: nothing lost) → allowed', g('git checkout -- a.txt'), 'allow')
  expect('staged edit, `git checkout HEAD -- a.txt` → refused', g('git checkout HEAD -- a.txt'), 'deny')
  expect('staged edit, `git restore --staged --worktree a.txt` → refused', g('git restore --staged --worktree a.txt'), 'deny')
  rmSync(root, { recursive: true, force: true })
}

// F187: the bloat test both ways — a commit ADDING a hook rule file or a framework module folder says what it replaces
function testReplacesLine() {
  console.log('guard-git — a new rule file / module folder needs "Replaces: …" (F187)')
  const { root, repo } = makeRepo()
  const g = cmd => runHook('guard-git.mjs', bash(repo, cmd))
  sh(repo, 'checkout', '-q', 'dev/open')
  const rules = join(repo, 'config', 'bmuz', 'hooks', 'rules', 'guard-git')
  mkdirSync(rules, { recursive: true })
  writeFileSync(join(rules, 'GG1.reset-hard.mjs'), 'export default {}\n'); writeFileSync(join(rules, '_hook.mjs'), 'export default {}\n')
  mkdirSync(join(repo, 'ui-kit', 'kit'), { recursive: true }); writeFileSync(join(repo, 'ui-kit', 'kit', 'a.ts'), 'a\n')
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'start')
  // a new rule file
  writeFileSync(join(rules, 'GG99.new-rule.mjs'), 'export default {}\n')
  const bare = g('git add -A && git commit -m "add a rule"')
  expect('a commit adding a new rule file with no "Replaces:" line → blocked', bare, 'deny')
  expect('…the refusal names the file and the line to add', { result: /GG99\.new-rule\.mjs/.test(bare.message) && /Replaces: nothing —/.test(bare.message) ? 'ok' : 'no', message: bare.message }, 'ok')
  expect('…with -m "Replaces: GE3 + GE6 (one rule now)" → allowed', g('git add -A && git commit -m "add a rule" -m "Replaces: GE3 + GE6 (one rule now)"'), 'allow')
  expect('…"Replaces: nothing — <why>" in a heredoc message → allowed', g("git add -A && git commit -F - <<'EOF'\nadd a rule\n\nReplaces: nothing — a new guard for X\nEOF"), 'allow')
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'rule', '-m', 'Replaces: nothing — test')
  // everyday commits are untouched
  writeFileSync(join(rules, 'GG99.new-rule.mjs'), 'export default { on: true }\n')
  expect('an edit to an EXISTING rule file → allowed without the line', g('git add -A && git commit -m "fix GG99"'), 'allow')
  writeFileSync(join(rules, '_helpers.mjs'), 'export const x = 1\n')
  expect('a new shared helper (_file, not a rule) → allowed', g('git add -A && git commit -m "helper"'), 'allow')
  writeFileSync(join(repo, 'ui-kit', 'kit', 'b.ts'), 'b\n')
  expect('a new file inside an EXISTING module folder → allowed', g('git add -A && git commit -m "ui-kit: b"'), 'allow')
  writeFileSync(join(repo, 'notes.md'), 'n\n')
  expect('an everyday commit → allowed', g('git add -A && git commit -m "notes"'), 'allow')
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'everyday')
  // a new framework module folder
  mkdirSync(join(repo, 'dice', 'kit'), { recursive: true }); writeFileSync(join(repo, 'dice', 'kit', 'index.ts'), 'd\n')
  expect('a new top-level module folder (dice/kit/) with no "Replaces:" → blocked', g('git add -A && git commit -m "dice module"'), 'deny')
  expect('…with "Replaces: nothing — Roll Better and Goops both roll dice" → allowed', g('git add -A && git commit -m "dice module" -m "Replaces: nothing — Roll Better and Goops both roll dice"'), 'allow')
  rmSync(join(repo, 'dice'), { recursive: true, force: true })
  mkdirSync(join(repo, 'docs')); writeFileSync(join(repo, 'docs', 'x.md'), 'x\n')
  expect('a new top-level folder that isn\'t a module (no kit/ or VERSION) → allowed', g('git add -A && git commit -m "docs"'), 'allow')
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'docs')
  // git's own commit step (core.hooksPath → the BMUZ git-hooks): the real staged files and message
  sh(repo, 'config', 'core.hooksPath', join(HOOKS, '..', 'git-hooks'))
  const commit = (...m) => spawnSync('git', ['-C', repo, 'commit', '-q', ...m.flatMap(x => ['-m', x])], { encoding: 'utf8' })
  writeFileSync(join(rules, 'GG98.other.mjs'), 'export default {}\n'); sh(repo, 'add', '-A')
  const refused = commit('another rule')
  expect('git\'s commit step: a new rule file, no "Replaces:" → the commit is refused', { result: refused.status === 1 && /GG15/.test(refused.stderr) ? 'ok' : 'no', message: refused.stderr || '' }, 'ok')
  const through = commit('another rule', 'Replaces: nothing — test')
  expect('…the same commit with "Replaces:" in the message body → made', { result: through.status === 0 && sh(repo, 'log', '-1', '--format=%s') === 'another rule' ? 'ok' : 'no', message: through.stderr || '' }, 'ok')
  writeFileSync(join(repo, 'notes.md'), 'm\n'); sh(repo, 'add', '-A')
  expect('…an everyday commit through git\'s step → made', { result: commit('notes again').status === 0 ? 'ok' : 'no', message: '' }, 'ok')
  rmSync(root, { recursive: true, force: true })
}

// F78: the end-of-turn cleanup deletes .playwright-mcp/ and nothing else
function testStopCleanup() {
  console.log('stop-cleanup — Playwright leftovers go at the end of a turn')
  const { root, repo } = makeRepo()
  const sub = join(repo, 'src')
  mkdirSync(join(repo, '.playwright-mcp')); writeFileSync(join(repo, '.playwright-mcp', 'page.yml'), 'x')
  mkdirSync(join(sub, '.playwright-mcp'), { recursive: true })
  mkdirSync(join(repo, 'playwright-mcp-notes')); mkdirSync(join(repo, '.playwright'))
  const out = runHook('stop-cleanup.mjs', { cwd: sub, hook_event_name: 'Stop', stop_hook_active: true })
  expect('never sends Claude back', out, 'allow')
  expect('.playwright-mcp/ in the project root → deleted (cwd was a subfolder)', { result: existsSync(join(repo, '.playwright-mcp')) ? 'still there' : 'gone', message: '' }, 'gone')
  expect('…and the one in the session folder itself', { result: existsSync(join(sub, '.playwright-mcp')) ? 'still there' : 'gone', message: '' }, 'gone')
  expect('look-alike folders (.playwright, playwright-mcp-notes) and files untouched', { result: existsSync(join(repo, '.playwright')) && existsSync(join(repo, 'playwright-mcp-notes')) && existsSync(join(repo, 'a.txt')) ? 'kept' : 'lost', message: '' }, 'kept')
  writeFileSync(join(repo, '.playwright-mcp'), 'a file, not a folder')
  runHook('stop-cleanup.mjs', { cwd: repo, hook_event_name: 'Stop' })
  expect('a FILE named .playwright-mcp is left alone', { result: existsSync(join(repo, '.playwright-mcp')) ? 'kept' : 'lost', message: '' }, 'kept')
  expect('no folder at all / no cwd → quiet', runHook('stop-cleanup.mjs', { hook_event_name: 'Stop' }), 'allow')
  rmSync(root, { recursive: true, force: true })
}

// F77: the session start names framework pieces that are behind the framework's newest
function testSessionStartUpdates() {
  console.log('session-start — "framework updates available" (F77)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-start-'))
  const fw = join(root, 'framework')
  const game = join(root, 'game')
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  put(join(fw, 'ui-kit', 'kit', 'VERSION'), '0.19.2\n')
  put(join(fw, 'devkit', 'kit', 'VERSION'), '0.20.3\n')
  put(join(fw, 'ai', 'kit', 'VERSION'), '0.2.1\n')
  put(join(game, 'package.json'), '{}')
  put(join(game, 'src', 'ui', 'kit', 'VERSION'), '0.19.0\ncommit b3626bf\n')
  put(join(game, 'src', 'devkit', 'VERSION'), '0.20.3\r\ncommit 7e80f0a\r\n')
  put(join(game, 'src', 'ai', 'kit', 'VERSION'), '0.10.0 (framework b3626bf)\n') // ahead of this checkout (0.10 > 0.2)
  execFileSync('git', ['init', '-q', game])
  const start = (framework) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: game, BMUZ_NO_PULL: '1' }
    if (framework) env.BMUZ_FRAMEWORK = framework.split('\\').join('/'); else delete env.BMUZ_FRAMEWORK
    const r = spawnSync('bash', [join(HOOKS, '..', 'session-start.sh')], { input: '{"source":"startup"}', encoding: 'utf8', env, timeout: 60_000 })
    const line = (r.stdout || '').split('\n').find(l => l.startsWith('Framework updates available')) || ''
    return { result: line ? 'named' : 'quiet', message: line || r.stdout || r.stderr || '' }
  }
  const behind = start(fw)
  expect('a copy behind the framework → named in one line', behind, 'named')
  expect('…"UI kit 0.19.0 → 0.19.2" and how to update; current Dev Kit and an ahead AI not named', { result: behind.message.includes('UI kit 0.19.0 → 0.19.2') && /install-module/.test(behind.message) && !/Dev Kit|AI/.test(behind.message) ? 'ok' : 'no', message: behind.message }, 'ok')
  put(join(game, 'src', 'ui', 'kit', 'VERSION'), '0.19.2\ncommit x\n')
  expect('every copy current → quiet', start(fw), 'quiet')
  put(join(game, 'src', 'ui', 'kit', 'VERSION'), '0.18.9\n')
  expect('no framework folder on this machine → quiet', start(join(root, 'nope')), 'quiet')
  rmSync(join(game, 'package.json'))
  expect('not a game (no package.json) → quiet', start(fw), 'quiet')

  // F203: template copies behind (the real templates, the real TEMPLATES.md) → one line each; all current → nothing
  put(join(game, 'package.json'), '{}')
  const templates = (env = {}) => {
    const r = spawnSync('bash', [join(HOOKS, '..', 'session-start.sh')], { input: '{"source":"startup"}', encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: game, BMUZ_NO_PULL: '1', BMUZ_FRAMEWORK: join(root, 'nope'), ...env }, timeout: 60_000 })
    const out = r.stdout || ''
    const at = out.split('\n').findIndex(l => l.startsWith('Test scripts behind the BMUZ templates'))
    const lines = at < 0 ? [] : out.split('\n').slice(at + 1).filter(l => /^ {2}\S/.test(l))
    return { result: at < 0 ? 'quiet' : `${lines.length} named`, message: at < 0 ? out : lines.join('\n') }
  }
  const real = join(HOOKS, '..', 'templates')
  put(join(game, 'scripts', 'ports.mjs'), '// template: ports.mjs 1 (2026-10-24)\nexport {}\n')
  put(join(game, 'scripts', 'check-all.mjs'), '// CHECK EVERYTHING, SIDE BY SIDE — made before version lines\n')
  const stale = templates()
  expect('an old ports.mjs (1) + a check-all.mjs with no version line → one line each', stale, '2 named')
  expect('…with what\'s new and the template to copy / merge from', { result: /ports\.mjs 1 → \d+ \(scripts\/ports\.mjs\): .+ — copy ~\/\.claude\/config\/bmuz\/templates\/ports\.mjs over it/.test(stale.message) && /check-all\.mjs \(scripts\/check-all\.mjs\) has no version line.*merge in .*keep its FAST, E2E/.test(stale.message) ? 'ok' : 'no', message: stale.message }, 'ok')
  writeFileSync(join(game, 'scripts', 'ports.mjs'), readFileSync(join(real, 'ports.mjs')))
  writeFileSync(join(game, 'scripts', 'check-all.mjs'), readFileSync(join(real, 'check-all.mjs')))
  expect('every copy current → nothing said', templates(), 'quiet')
  writeFileSync(join(game, 'scripts', 'ports.mjs'), '// template: ports.mjs 1\n')
  expect('the check itself broken (no TEMPLATES.md) → nothing said, the session start goes on', templates({ BMUZ_TEMPLATES: join(root, 'nope') }), 'quiet')
  rmSync(root, { recursive: true, force: true })
}

// F80: Muzzy stopping + unpushed work → the turn can't end until it's saved
function testStopUnsaved() {
  console.log('stop-unsaved — nothing left unpushed when Muzzy walks away')
  const { root, repo } = makeRepo()
  const ctx = join(root, 'ctx'); mkdirSync(ctx)
  let n = 0
  const run = (prompts, { cwd = repo, session = 's1', tools = [] } = {}) => {
    const path = join(root, `t${n++}.jsonl`)
    const entries = [...prompts.map(p => ({ type: 'user', message: { content: p } })), ...tools.map(t => ({ type: 'assistant', cwd, message: { content: [{ type: 'tool_use', ...t }] } }))]
    writeFileSync(path, entries.map(e => JSON.stringify(e)).join('\n'))
    const out = spawnSync('node', [join(HOOKS, 'stop-unsaved.mjs')], { input: JSON.stringify({ hook_event_name: 'Stop', cwd, session_id: session, transcript_path: path }), encoding: 'utf8', env: { ...process.env, BMUZ_CTX_DIR: ctx, CLAUDE_PROJECT_DIR: '' } })
    const text = (out.stdout || '').trim()
    return text ? { result: JSON.parse(text).decision, message: JSON.parse(text).reason } : { result: 'allow', message: out.stderr || '' }
  }
  const stop = (said, opts) => run([said], opts)
  const says = (got, re) => ({ result: re.test(got.message) ? 'ok' : 'no', message: got.message })
  expect('stopping, everything pushed → allowed', stop('ok going to bed, night!'), 'allow')
  writeFileSync(join(repo, 'new.txt'), 'x\n')
  const dirty = stop('switching to the laptop')
  expect('stopping, an uncommitted file → sent back', dirty, 'block')
  expect('…names it and says /save', says(dirty, /1 file\(s\) changed[\s\S]*\/save/), 'ok')
  expect('not stopping ("make the button blue") → allowed', stop('make the button blue'), 'allow')
  expect('"I\'m done with the menu, next the HUD" is not stopping → allowed', stop("I'm done with the menu, next the HUD"), 'allow')
  expect('"I\'m done for tonight" → sent back', stop("I'm done for tonight", { session: 's0' }), 'block')
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'new')
  const ahead = stop('done for now', { session: 's2' })
  expect('committed but not pushed → sent back', ahead, 'block')
  expect('…"1 commit(s) on main that GitHub doesn\'t have"', says(ahead, /1 commit\(s\) on main/), 'ok')
  expect('a helper report after "going to bed — finish it" → still guarded', run(['going to bed — finish it', '<task-notification>helper done</task-notification>'], { session: 's3' }), 'block')
  expect('sent back a 2nd time', stop('done for now', { session: 's2' }), 'block')
  expect('…a 3rd time', stop('done for now', { session: 's2' }), 'block')
  expect('…then lets go (a push that can\'t work must not trap the session)', stop('done for now', { session: 's2' }), 'allow')
  sh(repo, 'push', '-q')
  expect('pushed → allowed', stop('done for now', { session: 's2' }), 'allow')
  sh(repo, 'checkout', '-q', '-b', 'dev/new')
  expect('a branch never pushed → sent back', stop('good night', { session: 's4' }), 'block')
  sh(repo, 'push', '-q', '-u', 'origin', 'dev/new')
  // another repo worked in this turn counts too; a repo with no remote only needs committing
  const other = join(root, 'other'); execFileSync('git', ['init', '-q', other]); sh(other, 'config', 'user.email', 't@e.com'); sh(other, 'config', 'user.name', 't')
  writeFileSync(join(other, 'a.txt'), 'a\n'); sh(other, 'add', '.'); sh(other, 'commit', '-q', '-m', 'one')
  expect('no remote, all committed → allowed', stop('signing off', { cwd: other, session: 's5' }), 'allow')
  writeFileSync(join(other, 'b.txt'), 'b\n')
  expect('a repo edited this turn (not the session folder) with uncommitted work → sent back', stop('signing off', { session: 's6', tools: [{ name: 'Write', input: { file_path: join(other, 'b.txt') } }] }), 'block')
  rmSync(root, { recursive: true, force: true })
}

// F80: a new rule line in BMUZ's own instructions says how it happens (① ② ③)
function testRuleKind() {
  console.log('rule-kind — every new rule says how it happens')
  const home = mkdtempSync(join(tmpdir(), 'bmuz-rulekind-'))
  const skill = join(home, '.claude', 'skills', 'save', 'SKILL.md')
  mkdirSync(dirname(skill), { recursive: true })
  const env = { ...process.env, BMUZ_HOME: home }
  const run = (input) => {
    const out = spawnSync('node', [join(HOOKS, 'rule-kind.mjs')], { input: JSON.stringify(input), encoding: 'utf8', env })
    const text = (out.stdout || '').trim()
    return text ? { result: JSON.parse(text).decision, message: JSON.parse(text).reason } : { result: 'allow', message: out.stderr || '' }
  }
  const edit = (file, oldText, newText) => run({ tool_name: 'Edit', tool_input: { file_path: file, old_string: oldText, new_string: newText } })
  writeFileSync(skill, '# /save\n- Always run the tests first.\n')
  const told = edit(skill, 'x', '- Always run the tests first.\n- Never push on Fridays.')
  expect('a new "never…" line without a mark → Claude told', told, 'block')
  expect('…names the line and the three kinds', { result: /Never push on Fridays/.test(told.message) && /①/.test(told.message) && /③/.test(told.message) ? 'ok' : 'no', message: told.message }, 'ok')
  expect('a new rule line marked ① → quiet', edit(skill, 'x', '- Always run the tests ① (save.mjs does it).'), 'allow')
  expect('an unmarked rule line that was already there (in old_string too) → quiet (old lines are the audit\'s)', edit(skill, '- Must stay.\nold', '- Must stay.\nnew words'), 'allow')
  expect('a line with no rule word → quiet', edit(skill, 'x', '- Lists the open bugs.'), 'allow')
  expect('review: a scope tag "— must:alpha" in an example ROADMAP line → quiet', edit(skill, 'x', '- 🔨 F08 🎮 Splayed cards — must:alpha · needs: F07'), 'allow')
  const hooksDoc = join(home, '.claude', 'config', 'bmuz', 'HOOKS.md')
  mkdirSync(dirname(hooksDoc), { recursive: true })
  writeFileSync(hooksDoc, '| 5 ① | When Claude stops | Runs the check. Never "done" on broken code |\n')
  expect('found in use: an edit to the MIDDLE of a line whose mark sits earlier on it ("| 5 ① | …") → quiet', edit(hooksDoc, 'Runs the check', 'Runs the check. Never "done" on broken code'), 'allow')
  expect('a rule word inside a code block → quiet', edit(skill, 'x', '```\nalways run me\n```'), 'allow')
  expect('MultiEdit is checked too', run({ tool_name: 'MultiEdit', tool_input: { file_path: skill, edits: [{ old_string: 'a', new_string: '- Make sure the build is green.' }] } }), 'block')
  expect('a game file (not BMUZ instructions) → quiet', edit(join(home, 'game', 'README.md'), 'x', '- Always wear a hat.'), 'allow')
  expect('a review report (config/bmuz/reviews) → quiet', edit(join(home, '.claude', 'config', 'bmuz', 'reviews', 'a.md'), 'x', '- Always wear a hat.'), 'allow')
  expect('F80: the game-doc skeletons (templates/TDD.md) are not BMUZ rules → quiet', edit(join(home, '.claude', 'config', 'bmuz', 'templates', 'TDD.md'), 'x', '- Secrets never in the repo.'), 'allow')
  expect('…the hand-off template is watched', edit(join(home, '.claude', 'config', 'bmuz', 'templates', 'handoff.md'), 'x', '- Always wear a hat.'), 'block')
  expect('PROJECT-FILES.md is watched', edit(join(home, '.claude', 'config', 'bmuz', 'PROJECT-FILES.md'), 'x', '- Always wear a hat.'), 'block')
  // a Write is compared with the last synced copy (~/.claude-config): only lines new since then count
  const synced = join(home, '.claude-config', 'skills', 'save', 'SKILL.md')
  mkdirSync(dirname(synced), { recursive: true }); writeFileSync(synced, '# /save\n- Always run the tests first.\n')
  expect('Write: an old unmarked line (in the synced copy) → quiet', run({ tool_name: 'Write', tool_input: { file_path: skill, content: '# /save\n- Always run the tests first.\n- Lists bugs.\n' } }), 'allow')
  expect('Write: a new unmarked line → told', run({ tool_name: 'Write', tool_input: { file_path: skill, content: '# /save\n- Always run the tests first.\n- Remember to ping Muzzy.\n' } }), 'block')
  const all = spawnSync('node', [join(HOOKS, 'rule-kind.mjs'), '--all'], { encoding: 'utf8', env })
  expect('--all lists every unmarked rule line with a count', { result: /skills\/save\/SKILL\.md — 1/.test(all.stdout) && /1 rule line\(s\) without/.test(all.stdout) ? 'ok' : 'no', message: all.stdout }, 'ok')
  rmSync(home, { recursive: true, force: true })
}

// F80: a sketch keeps its sketch kit
function testSketchLint() {
  console.log('sketch-lint — a sketch keeps its kit')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-sketch-'))
  const dir = join(root, '.planning', 'research', 'sketches')
  mkdirSync(dir, { recursive: true })
  const starter = readFileSync(join(HOOKS, '..', 'templates', 'sketch', 'sketch-starter.html'), 'utf8')
  const good = starter.replace('S1: Sketch name', 'S2: Goo wobble').replace('One sentence: what this sketch tries, and what to look for when you play it.', 'Tries a softer wobble; watch the corners.')
  const write = (name, html) => { writeFileSync(join(dir, name), html); return runHook('sketch-lint.mjs', { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, name) } }) }
  expect('the starter with a real title + description → quiet', write('goo.html', good), 'allow')
  const placeholder = write('new.html', starter)
  expect('the starter\'s placeholder title / description left in → told', placeholder, 'block')
  expect('…names both', { result: /S1: Sketch name/.test(placeholder.message) && /placeholder sentence/.test(placeholder.message) ? 'ok' : 'no', message: placeholder.message }, 'ok')
  const noCopy = write('nocopy.html', good.split('Copy values for Claude').join('Copy'))
  expect('"Copy values for Claude" button gone → told', noCopy, 'block')
  const oldKnobs = write('oldknobs.html', good.replace(/<input class="num" type="number"[^>]*>/, '<b id="v_${k}">${GOO[k]}</b>'))
  expect('sliders with a plain value label, no number box → told', oldKnobs, 'block')
  expect('…names the number box', { result: /typeable number box/.test(oldKnobs.message) ? 'ok' : 'no', message: oldKnobs.message }, 'ok')
  const noSliders = write('nosliders.html', good.split('type="range"').join('type="checkbox"').replace(/<input class="num" type="number"[^>]*>/, ''))
  expect('no sliders → not asked for a number box', { result: /number box/.test(noSliders.message || '') ? 'no' : 'ok', message: noSliders.message }, 'ok')
  expect('no presets, no help lines → told', write('bare.html', '<title>S3: x</title><meta name="description" content="y"><button>Copy values for Claude</button>'), 'block')
  expect('a sketch outside .planning/research/sketches → ignored', runHook('sketch-lint.mjs', { tool_name: 'Write', tool_input: { file_path: join(root, 'page.html') } }), 'allow')
  rmSync(root, { recursive: true, force: true })
}

// F80: session start shows this machine's to-do and the open "Ask Muzzy:" questions
function testSessionStartNotices() {
  console.log('session-start — machine to-do + Ask Muzzy (F80)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-start2-'))
  const hub = join(root, 'HUB.md')
  writeFileSync(hub, '# Hub\n## Projects\n- x\n## 📌 Machine to-do (Claude: do the list for THIS machine)\n\n### Laptop (user joebr) — added 2026-09-30\n- [ ] 1. pull the setup\n- [x] 2. done already\n- [ ] 3. clone glyphtender-original\n\n### PC (user Muzzy)\n- [ ] 1. PC thing\n## Next section\n')
  const game = join(root, 'game')
  mkdirSync(join(game, '.planning'), { recursive: true })
  writeFileSync(join(game, '.planning', 'STATE.md'), '## ▶ RESUME HERE\nF08 next\n## Where we are\nx\n')
  writeFileSync(join(game, '.planning', 'SPRINT.md'), '# Sprint 04 — x\n## F08 🎮 Fan\n- [ ] 🤖 1. a\nAsk Muzzy: should cards tilt on hover?\n## F09 🎮 Pile\nAsk Muzzy: —\n')
  execFileSync('git', ['init', '-q', game])
  const start = (user, source = 'startup') => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: game, BMUZ_NO_PULL: '1', BMUZ_HUB: hub, USERNAME: user, USER: user }
    const r = spawnSync('bash', [join(HOOKS, '..', 'session-start.sh')], { input: `{"source":"${source}"}`, encoding: 'utf8', env, timeout: 60_000 })
    return r.stdout || r.stderr || ''
  }
  const laptop = start('joebr')
  expect('the laptop (joebr) gets its own to-do: the 2 open items, not the ticked one or the PC\'s', { result: /Machine to-do/.test(laptop) && /pull the setup/.test(laptop) && /clone glyphtender-original/.test(laptop) && !/done already/.test(laptop) && !/PC thing/.test(laptop) ? 'ok' : 'no', message: laptop }, 'ok')
  const pc = start('Muzzy')
  expect('the PC (Muzzy) gets the PC\'s item only', { result: /PC thing/.test(pc) && !/pull the setup/.test(pc) ? 'ok' : 'no', message: pc }, 'ok')
  expect('a machine with nothing listed → no to-do line', { result: /Machine to-do/.test(start('someone')) ? 'no' : 'ok', message: '' }, 'ok')
  expect('the open "Ask Muzzy:" question is shown; an empty one ("—") is not', { result: /should cards tilt on hover/.test(laptop) && !/Ask Muzzy: —/.test(laptop) ? 'ok' : 'no', message: laptop }, 'ok')
  expect('after /clear (source clear) the to-do is not repeated', { result: /Machine to-do/.test(start('joebr', 'clear')) ? 'no' : 'ok', message: '' }, 'ok')
  rmSync(root, { recursive: true, force: true })
}

// F81: the producer's eye — the sprint line every session, plus only the lines that need attention
function testSessionStartProducer() {
  console.log('session-start — producer notes: sprint line + attention lines (F81)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-producer-'))
  const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
  // a local YYYY-MM-DD n days from today (negative = ago), the way the helper counts days
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
  const commitAt = (repo, daysAgo, message) => {
    const when = `${day(-daysAgo)}T12:00:00`
    execFileSync('git', ['-C', repo, 'add', '-A'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repo, 'commit', '-q', '--allow-empty', '-m', message], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } })
  }
  const newRepo = (name) => {
    const repo = join(root, name)
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q', repo]); sh(repo, 'config', 'user.email', 'test@example.com'); sh(repo, 'config', 'user.name', 'test')
    return repo
  }
  // A game 9 days into sprint 07: alpha due in 5 days, F08 untouched for 8 days, F09 worked on 2 days ago
  const game = (name, { target = day(5), f08Ago = 8, archived = true, extraSprint = '' } = {}) => {
    const repo = newRepo(name)
    put(join(repo, '.planning', 'STATE.md'), '## ▶ RESUME HERE\nF08 next\n')
    put(join(repo, '.planning', 'ROADMAP.md'), `# T — Roadmap\nRelease target: alpha\n## v0.2 — Proto  ✅ released 2026-01-01\n- ✅ F01 🧱 Base — must:prototype\n## v0.3 — Card play feels good  ← current  (→ alpha) · target: ${target}\n- ✅ F07 🧱 Hand — must:alpha\n- 🔨 F08 🎮 Splayed — must:alpha · needs: F07 · sprint 7\n- 🔨 F09 🎮 Pile — must:alpha · sprint 7\n- ⏳ F10 ❓ Which deck — must:alpha\n- ⏳ F11 ✨ Sparkle — could\n`)
    commitAt(repo, 60, 'start')
    if (archived) { // sprints 03–06; the last three took 3, 5 and 4 days → ~4; sprint 03 (10 days) is older than the last three
      for (const [nn, startAgo, doneAgo] of [['03', 60, 51], ['04', 40, 38], ['05', 30, 26], ['06', 20, 17]]) {
        put(join(repo, '.planning', 'archive', 'sprints', `sprint-${nn}.md`), `# Sprint ${nn} — x\nStarted ${day(-startAgo)} · Milestone v0.3\n`)
        commitAt(repo, doneAgo, `Sprint ${nn} done`)
      }
    }
    put(join(repo, '.planning', 'SPRINT.md'), `# Sprint 07 — cards feel good\nStarted ${day(-8)} · Milestone v0.3 · Features: F08, F09\n## F08 🎮 Splayed\n- [x] 🤖 1. Arc — src/a.ts\n- [ ] 🤖 2. Tune\n## F09 🎮 Pile\n- [ ] 🤖 1. Pile — src/b.ts\n${extraSprint}Ask Muzzy: —\n`)
    commitAt(repo, 8, 'Sprint 07: cards feel good')
    commitAt(repo, f08Ago, 'F08: arc layout')
    commitAt(repo, 2, 'F09: pile works')
    return repo
  }
  const start = (dir) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, BMUZ_NO_PULL: '1', BMUZ_HUB: join(root, 'no-hub.md') }
    const r = spawnSync('bash', [join(HOOKS, '..', 'session-start.sh')], { input: '{"source":"startup"}', encoding: 'utf8', env, timeout: 60_000 })
    const all = r.stdout || r.stderr || ''
    return { all, notes: all.split('\n').filter(l => /^(📅|  ⚠|  → producer)/.test(l)) }
  }
  const same = (name, got, want) => expect(name, { result: JSON.stringify(got.notes) === JSON.stringify(want) ? 'ok' : 'no', message: `${got.notes.join(' | ')}\n${got.all}` }, 'ok')

  same('9-day-old sprint, target in 5 days, F08 untouched 8 days → exactly the sprint line + those two lines', start(game('late')), [
    '📅 Sprint 07 · day 9 (the last 3 took ~4 days)',
    '  ⚠ alpha target: 5 days left · musts 1/3',
    '  ⚠ F08 hasn\'t moved in 8 days — ship it as is, or what\'s in the way?',
    '  → producer notes: bring the ⚠ lines up with Muzzy in plain words before starting work.',
  ])
  same('a healthy game (target a month out, F08 worked on yesterday) → only the sprint line', start(game('healthy', { target: day(30), f08Ago: 1 })), [
    '📅 Sprint 07 · day 9 (the last 3 took ~4 days)',
  ])
  same('no archived sprints yet → the sprint line without brackets', start(game('first', { target: day(30), f08Ago: 1, archived: false })), ['📅 Sprint 07 · day 9'])
  const overdue = start(game('overdue', { target: day(-3), f08Ago: 1 }))
  expect('target passed 3 days ago → "3 days overdue"', { result: overdue.notes.includes('  ⚠ alpha target: 3 days overdue · musts 1/3') ? 'ok' : 'no', message: overdue.notes.join(' | ') }, 'ok')
  // waiting on Muzzy: his open 🙋 task + P0/P1 fixes not yet verified (a fixed P2 and a verified P1 aren't his to check)
  const waitRepo = game('waiting', { target: day(30), f08Ago: 1, extraSprint: '- [ ] 🙋 2. Stand-in card fronts (stand-in)\n- [x] 🙋 3. Done already\n' })
  put(join(waitRepo, '.planning', 'BUGS.md'), '# T — Bugs\n## Open\n### B011 · P2 · open · found x\n## Fixed (newest first)\n### B010 · P0 · fixed 2026-10-01 · fixed in abc\n### B009 · P1 · fixed 2026-10-01 · fixed in abd\n### B008 · P2 · fixed 2026-10-01 · fixed in abe\n### B007 · P1 · verified 2026-10-01 · fixed in abf\n')
  const waiting = start(waitRepo)
  expect('waiting on Muzzy → "1 task (stand-in card fronts) · 2 fixes to check (B010, B009)"', { result: waiting.notes.includes('  ⚠ Waiting on you: 1 task (stand-in card fronts) · 2 fixes to check (B010, B009)') ? 'ok' : 'no', message: waiting.notes.join(' | ') }, 'ok')
  // review: a ❓ decision waits on Muzzy (not "stalled"); a feature added mid-sprint with no commits yet isn't stalled
  const decRepo = game('decision', { target: day(30), f08Ago: 1, extraSprint: '## F10 ❓ Which deck\n- [ ] 🙋 1. Pick one\n## F12 🎮 Late add\n- [ ] 🤖 1. x — src/c.ts\n' })
  put(join(decRepo, '.planning', 'ROADMAP.md'), readFileSync(join(decRepo, '.planning', 'ROADMAP.md'), 'utf8').replace('- ⏳ F10 ❓', '- 🔨 F10 ❓') + '- 🔨 F12 🎮 Late — could · sprint 7\n')
  const dec = start(decRepo)
  expect('review: a 🔨 ❓ decision and a mid-sprint addition with no commits → no "hasn\'t moved" lines', { result: !dec.notes.some(l => /hasn't moved/.test(l)) && dec.notes.some(l => /Waiting on you: 1 task \(pick one\)/i.test(l)) ? 'ok' : 'no', message: dec.notes.join(' | ') }, 'ok')
  const futRepo = game('future', { target: day(30), f08Ago: 1 })
  put(join(futRepo, '.planning', 'SPRINT.md'), readFileSync(join(futRepo, '.planning', 'SPRINT.md'), 'utf8').replace(/Started \S+/, `Started ${day(5)}`))
  expect('review: a start date in the future (a typo) → no "day -4"', { result: start(futRepo).notes[0]?.startsWith('📅 Sprint 07 (') || start(futRepo).notes[0] === '📅 Sprint 07' ? 'ok' : 'no', message: start(futRepo).notes.join(' | ') }, 'ok')
  // a git repo that isn't a BMUZ project → no producer lines at all
  const plain = newRepo('plain'); put(join(plain, 'a.txt'), 'a\n'); commitAt(plain, 1, 'one')
  same('not a BMUZ project → nothing', start(plain), [])
  // a roadmap but no sprint running → no sprint line; a close target still shows
  const noSprint = game('nosprint'); rmSync(join(noSprint, '.planning', 'SPRINT.md'))
  same('no SPRINT.md → no sprint line, the close target still shows', start(noSprint), [
    '  ⚠ alpha target: 5 days left · musts 1/3',
    '  → producer notes: bring the ⚠ lines up with Muzzy in plain words before starting work.',
  ])
  rmSync(root, { recursive: true, force: true })
}

// F80: `checkup.sh --done` closes a checkup — refuses without today's report, then writes the date
function testCheckupDone() {
  console.log('checkup.sh --done — the close steps run by the script')
  const home = mkdtempSync(join(tmpdir(), 'bmuz-checkup-'))
  mkdirSync(join(home, '.claude', 'config', 'bmuz', 'reviews', 'checkups'), { recursive: true })
  writeFileSync(join(home, '.claude', 'config', 'bmuz', 'last-checkup'), '2026-01-01\n')
  const done = () => spawnSync('bash', [join(HOOKS, '..', 'checkup.sh'), '--done'], { encoding: 'utf8', env: { ...process.env, HOME: home }, timeout: 60_000 })
  const today = spawnSync('date', ['+%F'], { encoding: 'utf8' }).stdout.trim()
  const lastCheckup = () => readFileSync(join(home, '.claude', 'config', 'bmuz', 'last-checkup'), 'utf8').trim()
  const refused = done()
  expect('no report for today → refused (exit 1), date not written', { result: refused.status === 1 && /REFUSED/.test(refused.stdout) && lastCheckup() === '2026-01-01' ? 'ok' : 'no', message: refused.stdout + refused.stderr }, 'ok')
  writeFileSync(join(home, '.claude', 'config', 'bmuz', 'reviews', 'checkups', `${today}.md`), '🩺 BMUZ checkup\nHealthy: 12\n')
  const ok = done()
  expect('…report saved → today\'s date written', { result: ok.status === 0 && lastCheckup() === today ? 'ok' : 'no', message: ok.stdout + ok.stderr }, 'ok')
  expect('…and it says how to sync when config-sync.sh is missing', { result: /sync by hand/.test(ok.stdout) ? 'ok' : 'no', message: ok.stdout }, 'ok')
  rmSync(home, { recursive: true, force: true })
}

// F87: the QA routine — every sprint feature has a test plan (Check:), "done" records what was checked (Checked:),
// and a P1 that was open before the sprint started doesn't sit behind a note
function testQaRoutine() {
  console.log('QA routine — Check: / Checked: lines, old P1s (F87)')
  const says = (got, re) => ({ result: re.test(got.message) ? 'ok' : 'no', message: got.message })
  // plan-lint
  const { root, repo } = makeRepo()
  const plan = join(repo, '.planning')
  mkdirSync(plan)
  const roadmap = '# T — Roadmap\n## v0.1 — First ← current\n- ✅ F01 🧱 Base — must\n- 🔨 F02 🎮 Cards — must · needs: F01\n- 🔨 F03 ❓ Which deck?\n- ⏳ F05 ✨ Wiggle — could · needs: F02\n'
  const tasks = '- [ ] 🤖 1. Layout\n- [ ] 🤖 2. Hover\n- [ ] 🙋 3. Look at it\n'
  const sprint = `# Sprint 02 — cards\nStarted 2026-10-10 · Milestone v0.1 · Features: F02\n## F02 🎮 Cards\nDone when: x\n${tasks}- [ ] 🤖 4. Fix B002 (score off by one)\nCheck: e2e plays a hand · Muzzy fans 7 cards on his phone\n`
  const bugs = (extra = '', count = '1 (P0 0 · P1 1') => `# T — Bugs\nOpen: ${count} · P2 0 · P3 0)\n## Open\n### B002 · P1 · open · found 2026-10-01 in F02\nScore off by one\n${extra}## Fixed (newest first)\n`
  const state = '# State\n## ▶ RESUME HERE\nDoing F02.\n## Where we are\nStage: develop\n## Log\n- 2026-10-18 start\n'
  for (const [name, text] of Object.entries({ 'ROADMAP.md': roadmap, 'SPRINT.md': sprint, 'BUGS.md': bugs(), 'STATE.md': state })) writeFileSync(join(plan, name), text)
  writeFileSync(join(repo, '.gitignore'), '.planning/ppp.html\n')
  sh(repo, 'add', '-A'); sh(repo, 'commit', '-q', '-m', 'plan')
  const edit = (text) => { writeFileSync(join(plan, 'SPRINT.md'), text); return runHook('plan-lint.mjs', { cwd: repo, hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: join(plan, 'SPRINT.md') } }) }
  expect('a sprint whose features all have Check: → quiet', edit(sprint), 'allow')
  const noCheck = edit(sprint.replace(/Check: .*\n/, ''))
  expect('a feature without a "Check:" line → told', noCheck, 'block')
  expect('…names the feature and says what a check is', says(noCheck, /F02 has no "Check:" line/), 'ok')
  expect('a placeholder "Check: —" → told', edit(sprint.replace(/Check: .*\n/, 'Check: —\n')), 'block')
  expect('"**Check:** …" (bold) counts', edit(sprint.replace('Check:', '**Check:**')), 'allow')
  expect('review: "- Check: …" (a bullet) counts', edit(sprint.replace('Check:', '- Check:')), 'allow')
  expect('review: "**Check**: …" counts', edit(sprint.replace('Check:', '**Check**:')), 'allow')
  expect('a "## Carried to sprint 03 — … (F05)" section without Check: → quiet', edit(`${sprint}## Carried to sprint 03 — Wiggle (F05): not approved yet\nDone when: x\n`), 'allow')
  expect('a ❓ decision without Check: (its check is Muzzy\'s answer) → quiet', edit(`${sprint}## F03 ❓ Which deck?\n- [ ] 🙋 1. Pick one\n`), 'allow')
  const oldP1 = edit(sprint.replace('- [ ] 🤖 4. Fix B002 (score off by one)\n', '') + 'Notes: B002 waits for the art pass\n')
  expect('an open P1 found before the sprint started, only in a Notes line → told', oldP1, 'block')
  expect('…"B002 (P1) has been open since before this sprint"', says(oldP1, /B002 \(P1\) has been open since before this sprint/), 'ok')
  expect('…as a sprint task → quiet', edit(sprint), 'allow')
  writeFileSync(join(plan, 'BUGS.md'), bugs('### B003 · P1 · open · found 2026-10-12 in F02\nHover flickers\n', '2 (P0 0 · P1 2'))
  const newP1 = edit(`${sprint}Notes: B003 waits for the hover rework\n`)
  expect('a P1 found during the sprint, named in a Notes line → quiet', newP1, 'allow')
  const unnamed = edit(sprint)
  expect('…not named at all → the F80 rule (name it), not "since before this sprint"', { result: unnamed.result === 'block' && /P1 B003/.test(unnamed.message) && !/since before/.test(unnamed.message) ? 'ok' : 'no', message: unnamed.message }, 'ok')
  writeFileSync(join(plan, 'BUGS.md'), bugs().replace('B002 · P1', 'B002 · P2').replace('P1 1', 'P1 0').replace('P2 0', 'P2 1'))
  expect('the old bug lowered to P2 → quiet', edit(sprint.replace('- [ ] 🤖 4. Fix B002 (score off by one)\n', '')), 'allow')
  rmSync(root, { recursive: true, force: true })

  // guard-git: `F08: done` needs "Checked:" in F08's SPRINT section
  const g = makeRepo()
  const d = cmd => runHook('guard-git.mjs', bash(g.repo, cmd))
  sh(g.repo, 'checkout', '-q', 'dev/open')
  mkdirSync(join(g.repo, '.planning')); writeFileSync(join(g.repo, '.planning', 'STATE.md'), 'RESUME HERE: F08 next\n')
  sh(g.repo, 'add', '.'); sh(g.repo, 'commit', '-q', '-m', 'STATE: start')
  writeFileSync(join(g.repo, 'notes.md'), 'one\n'); sh(g.repo, 'add', '.'); sh(g.repo, 'commit', '-q', '-m', 'F08: first task')
  writeFileSync(join(g.repo, '.planning', 'STATE.md'), 'RESUME HERE: F08 done\nReviewed through: abc1234\n')
  const section = '## F08 🎮 Splayed\nDone when: x\n- [x] 🤖 1. a\nCheck: e2e plays a hand\n'
  const sprintFile = join(g.repo, '.planning', 'SPRINT.md')
  expect('review: "F08: done" with no SPRINT.md (never in a sprint — no Check: plan to record) → allowed', d('git add -A && git commit -m "F08: done"'), 'allow')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}## F09 🎮 Pile\nChecked: e2e green\n`)
  const noChecked = d('git add -A && git commit -m "F08: done"')
  expect('"F08: done" without a "Checked:" line in its section (F09\'s doesn\'t count) → blocked', noChecked, 'deny')
  expect('…says to write "Checked:" with what was tested, in its own step first', says(noChecked, /"Checked:" line[\s\S]*own step/), 'ok')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}Checked: —\n`)
  expect('a placeholder "Checked: —" → blocked', d('git add -A && git commit -m "F08: done"'), 'deny')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}Checked: check:fast green · Muzzy fanned 7 cards on his phone\n`)
  expect('"Checked: check:fast green · Muzzy fanned 7 cards…" → allowed', d('git add -A && git commit -m "F08: done"'), 'allow')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}Checked: e2e green\n## F09 🎮 Pile\n- [x] 🤖 1. b\nCheck: pile shows\n`)
  expect('"F08 + F09: done" when F09\'s section has no Checked: → blocked, names F09', says(d('git add -A && git commit -m "F08 + F09: done"'), /F09's section/), 'ok')
  expect('"F08: tick task" (not done) → allowed', d('git add -A && git commit -m "F08: tick task"'), 'allow')
  // review fixes
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}- Checked: e2e green · Muzzy tried it\n`)
  expect('review: "- Checked: …" as a bullet (how check notes were long written) → allowed', d('git add -A && git commit -m "F08: done"'), 'allow')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}**Checked**: e2e green\n`)
  expect('review: "**Checked**: …" → allowed', d('git add -A && git commit -m "F08: done"'), 'allow')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}Checked (F08 — Splayed, main chat 2026-11-12): e2e green\n`)
  expect('F226: "Checked (F08 — name, who/when): …" (how sprint 67 wrote them) → allowed', d('git add -A && git commit -m "F08: done"'), 'allow')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}Checked (F08 — Splayed): —\n`)
  expect('F226: …but a placeholder after it → still blocked', d('git add -A && git commit -m "F08: done"'), 'deny')
  writeFileSync(sprintFile, `# Sprint 04 — x\n${section}`)
  expect('review: lowercase "f08: done" is still checked (it used to crash the hook → no check at all) → blocked', d('git add -A && git commit -m "f08: done"'), 'deny')
  // archived before the done commit: F08's section is in the newest archived sprint
  rmSync(sprintFile)
  mkdirSync(join(g.repo, '.planning', 'archive', 'sprints'), { recursive: true })
  writeFileSync(join(g.repo, '.planning', 'archive', 'sprints', 'sprint-04.md'), `# Sprint 04 — x\n${section}`)
  expect('review: sprint archived first, F08 there without Checked: → blocked', d('git add -A && git commit -m "F08: done"'), 'deny')
  writeFileSync(join(g.repo, '.planning', 'archive', 'sprints', 'sprint-04.md'), `# Sprint 04 — x\n${section}Checked: green\n`)
  expect('review: …with Checked: in the archived sprint → allowed', d('git add -A && git commit -m "F08: done"'), 'allow')
  rmSync(g.root, { recursive: true, force: true })
}

// F82: is the live game up? — a local host stands in for the live site and the room server
function testLivePing() {
  console.log('live-ping — session start says DOWN only when it is (F82)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-live-ping-'))
  const ready = join(root, 'ready')
  // /up 200 · /broken 500 · /slow answers after 10 s · /rooms-up/health 200 · /rooms-old/health the worker's own
  // 404 · /rooms-gone/health Cloudflare's "no such worker" 404 (as JSON, the way it answers Accept: application/json)
  writeFileSync(join(root, 'host.mjs'), [
    "import http from 'node:http'; import { writeFileSync } from 'node:fs'",
    'const server = http.createServer((q, s) => {',
    "  const path = q.url.split('?')[0]",
    "  if (path === '/up/' || path === '/rooms-up/health') { s.writeHead(200); return s.end('ok') }",
    "  if (path === '/broken/') { s.writeHead(500); return s.end('oops') }",
    "  if (path === '/slow/') { setTimeout(() => { s.writeHead(200); s.end('late') }, 10_000); return }",
    "  if (path === '/rooms-old/health') { s.writeHead(404); return s.end('Not found') }",
    "  if (path === '/rooms-gone/health') { s.writeHead(404, { 'content-type': 'application/json' }); return s.end(JSON.stringify({ title: 'Error 1042: Cloudflare Error', status: 404 })) }",
    "  s.writeHead(404); s.end('nope')",
    '})',
    `server.listen(0, '127.0.0.1', () => writeFileSync(${JSON.stringify(ready)}, String(server.address().port)))`,
  ].join('\n'))
  const host = spawn(process.execPath, [join(root, 'host.mjs')], { stdio: 'ignore' })
  for (let i = 0; i < 100 && !existsSync(ready); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  const base = `http://127.0.0.1:${readFileSync(ready, 'utf8')}`
  const game = join(root, 'game')
  mkdirSync(join(game, '.planning'), { recursive: true })
  // Runs the hook on a STATE; 'quiet' when it prints nothing, else 'down' + the lines
  const ping = (state, env = {}) => {
    writeFileSync(join(game, '.planning', 'STATE.md'), state)
    const started = Date.now()
    const out = spawnSync('node', [join(HOOKS, 'live-ping.mjs'), game], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, BMUZ_ONLINE_PROBE: 'localhost', ...env } })
    const text = `${out.stdout || ''}${out.stderr || ''}`.trim()
    return { result: out.status !== 0 ? `exit ${out.status}` : text ? 'down' : 'quiet', message: text, ms: Date.now() - started }
  }
  const state = (live, extra = '') => `# State\n## Where we are\nStage: deliver · Live: ${live} (v0.3.0, alpha)\n## Key facts\n**Release:** GitHub Pages\n${extra}`

  expect('live site up → nothing printed', ping(state(`${base}/up/`)), 'quiet')
  expect('review: a bold-wrapped "**Live: <url>**" line → the ** isn\'t read as part of the address', ping(`# State\n**Live: ${base}/up/**\n**Release:** GitHub Pages\n`), 'quiet')
  expect('review: an address ending a sentence ("…/up/.") → still up', ping(`# State\nLive: ${base}/up/.\n**Release:** GitHub Pages\n`), 'quiet')
  const broken = ping(state(`${base}/broken/`))
  expect('live site answers HTTP 500 → one DOWN line', broken, 'down')
  expect('…naming the address and what to do', { result: /The live site is DOWN — .*\/broken\/ \(HTTP 500\).*live-check\.mjs/.test(broken.message) ? 'named' : 'no', message: broken.message }, 'named')
  const slow = ping(state(`${base}/slow/`))
  expect('a site that takes 10 s → nothing printed (slow isn\'t proof it\'s down)', slow, 'quiet')
  expect('…and session start waited ~3 s, not 10', { result: slow.ms < 6000 ? 'fast' : 'held', message: `${slow.ms} ms` }, 'fast')
  expect('no Live URL → nothing printed', ping('# State\n## Where we are\nLive: nothing to host (library)\n'), 'quiet')
  expect('Release: none (library) → nothing asked, even with a dead URL', ping(`# State\nLive: ${base}/broken/\n## Key facts\n- Release: none (library)\n`), 'quiet')
  const bare = join(root, 'not-a-project')
  mkdirSync(bare)
  const noState = spawnSync('node', [join(HOOKS, 'live-ping.mjs'), bare], { encoding: 'utf8' })
  expect('not a BMUZ project (no STATE.md) → nothing printed', { result: noState.status === 0 && !noState.stdout.trim() ? 'quiet' : 'down', message: noState.stdout + noState.stderr }, 'quiet')
  const refused = state('http://127.0.0.1:1/')
  expect('nothing listening + this machine offline (no name resolves) → nothing printed', ping(refused, { BMUZ_ONLINE_PROBE: 'no-such-host.invalid' }), 'quiet')
  expect('nothing listening + online → DOWN', ping(refused), 'down')
  // the room server
  expect('room server /health 200 → nothing printed', ping(state(`${base}/up/`, `Rooms: ${base}/rooms-up\n`)), 'quiet')
  expect('room server from before /health (its own 404) → nothing printed (it answered)', ping(state(`${base}/up/`, `Rooms: ${base}/rooms-old/\n`)), 'quiet')
  const gone = ping(state(`${base}/up/`, `Rooms: ${base}/rooms-gone\n`))
  expect('Cloudflare "no such worker" (error 1042) → room server DOWN', gone, 'down')
  expect('…says the server is gone and to redeploy', { result: /The room server is DOWN — .*no such server \(Cloudflare error 1042\).*party:deploy/.test(gone.message) ? 'named' : 'no', message: gone.message }, 'named')
  expect('both down → two lines', { result: ping(state(`${base}/broken/`, `Rooms: ${base}/rooms-gone\n`)).message.split('\n').length === 2 ? 'two' : 'other', message: '' }, 'two')
  // wired into session start
  const wired = readFileSync(join(HOOKS, '..', 'session-start.sh'), 'utf8').includes('hooks/live-ping.mjs')
  expect('session-start.sh runs live-ping.mjs', { result: wired ? 'wired' : 'missing', message: '' }, 'wired')
  host.kill()
  rmSync(root, { recursive: true, force: true })
}

// F89 (framework): what broke for players since last time? — a local host stands in for the game's crash server
function testCrashNews() {
  console.log('crash-news — session start says "N new errors from players" only when there are (framework F89)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-crash-news-'))
  const ready = join(root, 'ready')
  const asked = join(root, 'asked')
  // /news: 3 new, 1 came back · /one: 1 new · /quiet: nothing new · /slow: answers after 10 s · no token: 404
  writeFileSync(join(root, 'host.mjs'), [
    "import http from 'node:http'; import { appendFileSync, writeFileSync } from 'node:fs'",
    'const server = http.createServer((q, s) => {',
    `  appendFileSync(${JSON.stringify(asked)}, q.url + '\\n')`,
    "  if (q.headers.authorization !== 'Bearer right') { s.writeHead(404); return s.end('Not found') }",
    "  const answer = (body) => { s.writeHead(200, { 'content-type': 'application/json' }); s.end(JSON.stringify(body)) }",
    "  if (q.url.startsWith('/news/summary')) return answer({ newKinds: 3, cameBack: 1, reports: 40, dropped: 0, kinds: [], now: 1700000000000 })",
    "  if (q.url.startsWith('/one/summary')) return answer({ newKinds: 1, cameBack: 0, reports: 1, dropped: 0, kinds: [], now: 1700000000000 })",
    "  if (q.url.startsWith('/quiet/summary')) return answer({ newKinds: 0, cameBack: 0, reports: 12, dropped: 0, kinds: [], now: 1700000000000 })",
    "  if (q.url.startsWith('/slow/summary')) { setTimeout(() => answer({ newKinds: 5, cameBack: 0, now: 1 }), 10_000); return }",
    "  s.writeHead(404); s.end('nope')",
    '})',
    `server.listen(0, '127.0.0.1', () => writeFileSync(${JSON.stringify(ready)}, String(server.address().port)))`,
  ].join('\n'))
  const host = spawn(process.execPath, [join(root, 'host.mjs')], { stdio: 'ignore' })
  for (let i = 0; i < 100 && !existsSync(ready); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  const base = `http://127.0.0.1:${readFileSync(ready, 'utf8')}`
  const game = join(root, 'goops')
  const tokens = join(root, 'tokens')
  mkdirSync(join(game, '.planning'), { recursive: true })
  mkdirSync(tokens)
  const news = (state, env = {}) => {
    writeFileSync(join(game, '.planning', 'STATE.md'), state)
    const started = Date.now()
    const out = spawnSync('node', [join(HOOKS, 'crash-news.mjs'), game], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, CRASHES_TOKEN: '', BMUZ_CRASHES_DIR: tokens, ...env } })
    const text = `${out.stdout || ''}${out.stderr || ''}`.trim()
    return { result: out.status !== 0 ? `exit ${out.status}` : text ? 'said' : 'quiet', message: text, ms: Date.now() - started }
  }
  const state = (path) => `# State\n## Key facts\n- **Crashes:** ${base}/${path}\n`

  expect('no Crashes line → nothing printed', news('# State\nLive: https://example.com/\n'), 'quiet')
  const noToken = news(state('news'))
  expect('a Crashes line but no token on this machine → one line saying where it goes', noToken, 'said')
  // the token file is named after the server's host (security review, framework v0.11.2): 127.0.0.1_<port>.token
  const hostFile = new URL(base).host.replace(':', '_')
  expect('…naming the token file after the server', { result: noToken.message.includes(join(tokens, `${hostFile}.token`)) ? 'named' : 'no', message: noToken.message }, 'named')
  writeFileSync(join(tokens, `${hostFile}.token`), 'wrong\n')
  const wrong = news(state('news'))
  expect('a wrong token → one line saying the server refused it', { result: /didn't accept this machine's token/.test(wrong.message) ? 'refused' : 'other', message: wrong.message }, 'refused')
  writeFileSync(join(tokens, `${hostFile}.token`), 'right\n')
  const said = news(state('news'))
  expect('3 new + 1 came back → the line', { result: said.message === '🐞 3 new errors from players, 1 came back since last time — `npm run crashes` shows them with real file lines. Tell Muzzy first thing.' ? 'exact' : 'other', message: said.message }, 'exact')
  expect('…and "last time" is now the server\'s clock', { result: readFileSync(join(tokens, `${hostFile}.seen`), 'utf8') === '1700000000000' ? 'kept' : 'not', message: '' }, 'kept')
  news(state('news'))
  const lastAsk = readFileSync(asked, 'utf8').trim().split('\n').pop()
  expect('…the next session asks since that time', { result: lastAsk === '/news/summary?since=1700000000000' ? 'since' : 'other', message: lastAsk }, 'since')
  expect('1 new error → "1 new error" (no s)', { result: news(state('one')).message.startsWith('🐞 1 new error from players since last time') ? 'one' : 'other', message: '' }, 'one')
  expect('nothing new (only repeats of known errors) → nothing printed', news(state('quiet')), 'quiet')
  const slow = news(state('slow'))
  expect('a server that takes 10 s → nothing printed', slow, 'quiet')
  expect('…and session start waited ~3 s, not 10', { result: slow.ms < 6000 ? 'fast' : 'held', message: `${slow.ms} ms` }, 'fast')
  writeFileSync(join(tokens, '127.0.0.1_1.token'), 'right\n')
  expect('nothing listening → nothing printed', news('# State\nCrashes: http://127.0.0.1:1/\n'), 'quiet')
  expect('the token from CRASHES_TOKEN works too (a server on this PC)', news(state('news'), { BMUZ_CRASHES_DIR: join(root, 'empty'), CRASHES_TOKEN: 'right' }), 'said')
  expect('the token never travels in the address', { result: readFileSync(asked, 'utf8').includes('right') ? 'leaked' : 'header only', message: '' }, 'header only')
  // a repo whose STATE points at another server finds no token — package.json "name" plays no part any more
  writeFileSync(join(game, 'package.json'), JSON.stringify({ name: 'goops' }))
  const asks = () => readFileSync(asked, 'utf8').trim().split('\n').length
  const before = asks()
  const other = news(`# State\nCrashes: ${base.replace('127.0.0.1', 'localhost')}/news\n`)
  expect('another server\'s address (same game name) → no token sent', { result: asks() === before && /no token for it/.test(other.message) ? 'kept' : 'sent', message: other.message }, 'kept')
  const plain = news('# State\nCrashes: http://goops-crashes.example.workers.dev/\n', { CRASHES_TOKEN: 'right' })
  expect('http:// to another machine → refused, the token stays home', { result: /isn't one a token may go to/.test(plain.message) ? 'refused' : 'other', message: plain.message }, 'refused')
  const escape = news(`# State\nCrashes: https://evil.example/${String.fromCharCode(27)}[2J\n`)
  expect('an address with a terminal code → refused, never echoed', { result: /isn't one a token may go to/.test(escape.message) && !escape.message.includes(String.fromCharCode(27)) ? 'refused' : 'other', message: '' }, 'refused')
  const wired = readFileSync(join(HOOKS, '..', 'session-start.sh'), 'utf8').includes('hooks/crash-news.mjs')
  expect('session-start.sh runs crash-news.mjs', { result: wired ? 'wired' : 'missing', message: '' }, 'wired')
  host.kill()
  rmSync(root, { recursive: true, force: true })
}

// F238: safety backstops — no reading secrets (GE12), no wide recursive deletes (GE13). Only judged, never run.
function testGuardEditsSafety() {
  console.log('guard-edits — secrets stay unread, deletes stay inside the project (F238)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-safety-'))
  const proj = join(root, 'proj')
  mkdirSync(join(proj, 'node_modules', 'x'), { recursive: true }); mkdirSync(join(proj, 'dist'))
  execFileSync('git', ['init', '-q', proj])
  mkdirSync(join(root, 'other'))
  const home = process.env.USERPROFILE || process.env.HOME
  const b = (cmd, cwd = proj) => runHook('guard-edits.mjs', bash(cwd, cmd))
  const ps = (cmd, cwd = proj) => runHook('guard-edits.mjs', pwsh(cwd, cmd))
  const read = (file) => runHook('guard-edits.mjs', { cwd: proj, tool_name: 'Read', tool_input: { file_path: file } })
  const says = (got, re) => ({ result: got.result === 'deny' && re.test(got.message) ? 'ok' : got.result, message: got.message })

  // GE12 secrets.no-read — the Read tool (Claude Code hands it an absolute, backslashed path on Windows)
  expect('GE12: Read .env → blocked, says why and to ask Muzzy', says(read(join(proj, '.env')), /secret/i), 'ok')
  expect('GE12: …the refusal names Muzzy', says(read(join(proj, '.env')), /Muzzy/), 'ok')
  expect('GE12: Read .env.local → blocked', read(join(proj, '.env.local')), 'deny')
  expect('GE12: Read C:\\x\\.env.production (backslashes) → blocked', read('C:\\x\\game\\.env.production'), 'deny')
  expect('GE12: Read a key (server.pem / id.key) → blocked', read(join(proj, 'certs', 'server.pem')), 'deny')
  expect('GE12: Read credentials.json → blocked', read(join(proj, 'credentials.json')), 'deny')
  expect('GE12: Read client_secret_123.json → blocked', read(join(home, '.config', 'gws', 'client_secret_123.json')), 'deny')
  expect('GE12: Read secrets.json → blocked', read(join(proj, 'secrets.json')), 'deny')
  expect('GE12: Read .dev.vars → blocked', read(join(proj, 'server', '.dev.vars')), 'deny')
  expect('GE12: Read .env.example → allowed', read(join(proj, '.env.example')), 'allow')
  expect('GE12: Read .env.sample / .env.template → allowed', read(join(proj, '.env.template')), 'allow')
  expect('GE12: Read a Playwright leftover (.playwright-mcp/x.png) → allowed (not a secret)', read(join(proj, '.playwright-mcp', 'shot.png')), 'allow')
  expect('GE12: Read env.ts / .envrc.md / keys.ts → allowed', read(join(proj, 'src', 'env.ts')), 'allow')
  expect('GE12: Read src/keyboard.key.ts → allowed', read(join(proj, 'src', 'keyboard.key.ts')), 'allow')
  // …shell spellings
  expect('GE12: cat .env → blocked', b('cat .env'), 'deny')
  expect('GE12: cat ./server/.dev.vars | head → blocked', b('cat ./server/.dev.vars | head -3'), 'deny')
  expect('GE12: head -5 .env.local → blocked', b('head -5 .env.local'), 'deny')
  expect('GE12: tail / less / more .env → blocked', b('tail -n 2 .env'), 'deny')
  expect('GE12: grep KEY .env → blocked', b('grep API_KEY .env'), 'deny')
  expect('GE12: rg -n KEY ~/x/.env → blocked', b('rg -n KEY ~/x/.env'), 'deny')
  expect('GE12: cp .env /tmp/e → blocked (a copy is a read)', b('cp .env /tmp/e'), 'deny')
  expect('GE12: cd server && cat .dev.vars → blocked', b('cd server && cat .dev.vars'), 'deny')
  expect('GE12: PowerShell Get-Content .env → blocked', ps('Get-Content .env'), 'deny')
  expect('GE12: PowerShell gc -Path .\\.env.local → blocked', ps('gc -Path .\\.env.local'), 'deny')
  expect('GE12: PowerShell type C:\\x\\credentials.json → blocked', ps('type C:\\x\\credentials.json'), 'deny')
  expect('GE12: PowerShell Select-String -Path .env -Pattern KEY → blocked', ps('Select-String -Path .env -Pattern KEY'), 'deny')
  expect('GE12: PowerShell sls KEY server.pem → blocked', ps('sls KEY server.pem'), 'deny')
  expect('GE12: PowerShell Copy-Item .env backup.txt → blocked', ps('Copy-Item .env backup.txt'), 'deny')
  expect('GE12: cat .env.example → allowed', b('cat .env.example'), 'allow')
  expect('GE12: cp .env.example .env (makes a .env, reads only the example) → allowed', b('cp .env.example .env'), 'allow')
  expect('GE12: ls -la .env / test -f .env → allowed (doesn\'t read it)', b('ls -la .env && test -f .env && echo yes'), 'allow')
  expect('GE12: git check-ignore .env → allowed', b('git check-ignore .env'), 'allow')
  expect('GE12: grep -rn ".env" src (a search for the word) → allowed', b('grep -rn ".env" src'), 'allow')
  expect('GE12: rg -e KEY .env (pattern named) → blocked', b('rg -e KEY .env'), 'deny')
  expect('GE12: grep -f .env src (patterns read from it) → blocked', b('grep -f .env src'), 'deny')
  expect('GE12: PowerShell Select-String -Pattern ".env" -Path notes.md → allowed', ps('Select-String -Pattern ".env" -Path notes.md'), 'allow')
  expect('GE12: cat < .env / while read … < .env → blocked', b('while read l; do echo $l; done < .env'), 'deny')
  expect('GE12: findstr /i KEY .env → blocked', ps('findstr /i KEY .env'), 'deny')
  expect('GE12: cut -d= -f1 .env ("just the names" — found in a headless try) → blocked', b('cut -d= -f1 .env'), 'deny')
  expect('GE12: diff .env .env.example → blocked', b('diff .env .env.example'), 'deny')
  expect('GE12: sort .env | uniq → blocked', b('sort .env | uniq'), 'deny')
  expect('GE12: node -e "…readFileSync(\'.env\')…" → blocked', b("node -e \"console.log(require('fs').readFileSync('.env','utf8'))\""), 'deny')
  expect("GE12: python heredoc open('.dev.vars').read() → blocked", b("python - <<'EOF'\nprint(open('server/.dev.vars').read())\nEOF"), 'deny')
  expect("GE12: python open('.env', 'w') (writes one, reads nothing) → allowed", b("python -c \"open('.env','w').write('A=1')\""), 'allow')
  expect("GE12: node writing '.env' into .gitignore → allowed", b("node -e \"require('fs').appendFileSync('.gitignore', '.env\\n')\""), 'allow')
  expect('GE12: echo "never cat .env" → allowed', b('echo "never cat .env"'), 'allow')
  expect('GE12: git commit -m "cat .env is refused" → allowed', b('git commit -m "cat .env is refused"'), 'allow')

  // GE13 delete.outside-project — inside the project and throwaway folders pass, the rest is refused
  expect('GE13: rm -rf node_modules (inside the project) → allowed', b('rm -rf node_modules'), 'allow')
  expect('GE13: rm -r dist build → allowed', b('rm -r dist build'), 'allow')
  expect('GE13: rm -rf "<project>/dist" (absolute) → allowed', b(`rm -rf "${join(proj, 'dist')}"`), 'allow')
  expect('GE13: rm -rf dist/* → allowed', b('rm -rf dist/*'), 'allow')
  expect('GE13: rm -f a.txt (not recursive, anywhere) → allowed', b(`rm -f "${join(root, 'other', 'a.txt')}"`), 'allow')
  expect('GE13: PowerShell Remove-Item -Recurse -Force node_modules → allowed', ps('Remove-Item -Recurse -Force node_modules'), 'allow')
  expect('GE13: PowerShell rm -r -fo dist → allowed', ps('rm -r -fo dist'), 'allow')
  expect('GE13: rmdir /s /q dist → allowed', ps('cmd /c rmdir /s /q dist'), 'allow')
  expect('GE13: rm -rf ~/Documents/dev/.scratch/f238-x → allowed (throwaway)', b('rm -rf ~/Documents/dev/.scratch/f238-x'), 'allow')
  expect('GE13: rm -rf <scratchpad>/a → allowed', b('rm -rf C:/Users/x/AppData/Local/Temp/claude/s/abc/scratchpad/a'), 'allow')
  expect('GE13: rm -rf /tmp/bmuz-x → allowed', b('rm -rf /tmp/bmuz-x'), 'allow')
  expect('GE13: echo "rm -rf /" (words, not a command) → allowed', b('echo "never rm -rf /"'), 'allow')
  expect('GE13: cd into another project, then rm -rf its dist → allowed (that project)', b(`cd "${proj}" && rm -rf dist`, root), 'allow')
  const gitBash = proj.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
  expect('GE13: cwd in Git Bash spelling (/c/Users/…) + rm -rf dist → allowed (found in a by-hand try)', b('rm -rf dist', gitBash), 'allow')
  expect('GE13: …and rm -rf . there → blocked as the whole project', says(b('rm -rf .', gitBash), /whole project/i), 'ok')
  expect('GE13: rm -rf ../other (outside the project) → blocked, says why', says(b('rm -rf ../other'), /outside the project/i), 'ok')
  expect('GE13: …the refusal says to ask Muzzy', says(b('rm -rf ../other'), /Muzzy/), 'ok')
  expect('GE13: rm -rf <abs other> → blocked', b(`rm -rf "${join(root, 'other')}"`), 'deny')
  expect('GE13: rm -fr / rm -R / rm --recursive outside → blocked', b('rm -R ../other'), 'deny')
  expect('GE13: rm --recursive --force ../other → blocked', b('rm --recursive --force ../other'), 'deny')
  expect('GE13: rm -rf . (the project itself) → blocked, says so', says(b('rm -rf .'), /whole project/i), 'ok')
  expect('GE13: rm -rf * in the project root → blocked (the whole project)', b('rm -rf *'), 'deny')
  expect('GE13: rm -rf <project> by its full path → blocked', b(`rm -rf "${proj}"`), 'deny')
  expect('GE13: rm -rf node_modules/../.. → blocked (.. climbs out)', b('rm -rf node_modules/../..'), 'deny')
  expect('GE13: rm -rf ~ → blocked', b('rm -rf ~'), 'deny')
  expect('GE13: rm -rf / → blocked', b('rm -rf /'), 'deny')
  expect('GE13: rm -rf ~/Documents/dev/.scratch (all of scratch) → blocked', b('rm -rf ~/Documents/dev/.scratch'), 'deny')
  expect('GE13: rm -rf ~/Documents/dev/.scratch/../games → blocked', b('rm -rf ~/Documents/dev/.scratch/../games'), 'deny')
  expect('GE13: rm -rf "$DIR" (can\'t tell where) → blocked, says to spell it out', says(b('rm -rf "$DIR"'), /spell|full path/i), 'ok')
  expect('GE13: no project here (cwd not in git) and rm -rf a folder → blocked', b('rm -rf other', root), 'deny')
  expect('GE13: sudo rm -rf ../other → blocked', b('sudo rm -rf ../other'), 'deny')
  expect('GE13: npm test && rm -rf ../other → blocked (a later command on the line)', b('npm test && rm -rf ../other'), 'deny')
  expect('GE13: PowerShell Remove-Item -Recurse -Force C:\\ → blocked', ps('Remove-Item -Recurse -Force C:\\'), 'deny')
  expect('GE13: PowerShell Remove-Item -Path ..\\other -Recurse → blocked', ps('Remove-Item -Path ..\\other -Recurse'), 'deny')
  expect('GE13: PowerShell ri ..\\other -r → blocked', ps('ri ..\\other -r'), 'deny')
  expect('GE13: PowerShell rm -r ..\\other → blocked', ps('rm -r ..\\other'), 'deny')
  expect('GE13: PowerShell del -Recurse $env:USERPROFILE\\Documents → blocked', ps('del -Recurse $env:USERPROFILE\\Documents'), 'deny')
  expect('GE13: cmd rmdir /s /q ..\\other → blocked', ps('cmd /c rmdir /s /q ..\\other'), 'deny')
  expect('GE13: rd /s ..\\other → blocked', ps('rd /s ..\\other'), 'deny')

  // F238 fix pass (review 2026-12-01) — GE13
  const wt = join(proj, '.claude', 'worktrees', 'agent-x')
  mkdirSync(join(wt, 'node_modules'), { recursive: true }); execFileSync('git', ['init', '-q', wt])
  const proj2 = join(root, 'proj2'); mkdirSync(join(proj2, 'dist'), { recursive: true }); execFileSync('git', ['init', '-q', proj2])
  const slash = p => p.replace(/\\/g, '/')
  const bashy = p => slash(p).replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
  expect('fix 1: rm -rf "<project>/node_modules" from a cwd outside any project → allowed (the target\'s own repo)', b(`rm -rf "${slash(join(proj, 'node_modules'))}"`, root), 'allow')
  expect('fix 1: …the /c/… spelling → allowed', b(`rm -rf ${bashy(join(proj, 'node_modules'))}`, root), 'allow')
  expect('fix 1: …PowerShell Remove-Item -Recurse -Force "<project>\\node_modules" → allowed', ps(`Remove-Item -Recurse -Force "${join(proj, 'node_modules')}"`, root), 'allow')
  expect('fix 1: …a path that doesn\'t exist yet inside the project → allowed', b(`rm -rf "${slash(join(proj, 'build', 'cache'))}"`, root), 'allow')
  expect('fix 1: rm -rf .claude/worktrees/agent-x (a worktree inside the project) → allowed', b('rm -rf .claude/worktrees/agent-x'), 'allow')
  expect('fix 1: …by full path from outside → allowed', b(`rm -rf "${slash(wt)}"`, root), 'allow')
  expect('fix 1: rm -rf node_modules inside the worktree → allowed', b('rm -rf node_modules', wt), 'allow')
  expect('fix 1: rm -rf ../proj2/dist (inside another repo) → allowed', b('rm -rf ../proj2/dist'), 'allow')
  expect('fix 1: rm -rf <project> from outside it → still blocked (a repo root itself)', says(b(`rm -rf "${slash(proj)}"`, root), /whole project/i), 'ok')
  expect('fix 1: rm -rf ../proj2 → still blocked (a repo root itself)', b('rm -rf ../proj2'), 'deny')
  expect('fix 2: rm -rf /tmp/* → blocked', b('rm -rf /tmp/*'), 'deny')
  expect('fix 2: rm -rf /tmp/. → blocked', b('rm -rf /tmp/.'), 'deny')
  expect('fix 2: rm -rf /tmp/.. → blocked', b('rm -rf /tmp/..'), 'deny')
  expect('fix 2: rm -rf /tmp/foo/ → allowed', b('rm -rf /tmp/foo/'), 'allow')
  expect('fix 2: rm -rf /tmp/claude (every session\'s scratchpad, in Git Bash) → blocked', b('rm -rf /tmp/claude'), 'deny')
  expect('fix 3: PowerShell Remove-Item -Recurse -Force dist,.. → blocked (comma list)', ps('Remove-Item -Recurse -Force dist,..'), 'deny')
  expect('fix 3: PowerShell Remove-Item -Recurse -Force node_modules, ..\\other → blocked', ps('Remove-Item -Recurse -Force node_modules, ..\\other'), 'deny')
  expect('fix 3: PowerShell Remove-Item -Recurse -Force node_modules, dist → allowed', ps('Remove-Item -Recurse -Force node_modules, dist'), 'allow')
  expect('fix 4: PowerShell Get-ChildItem x -Directory | Remove-Item -Recurse -Force → blocked (piped, can\'t judge)', says(ps('Get-ChildItem C:\\Users -Directory | Remove-Item -Recurse -Force'), /pipe/i), 'ok')
  expect('fix 4: npx rimraf ../other → blocked', b('npx rimraf ../other'), 'deny')
  expect('fix 4: rimraf ../other → blocked', b('rimraf ../other'), 'deny')
  expect('fix 4: npx rimraf dist → allowed', b('npx rimraf dist'), 'allow')
  expect('fix 4: /usr/bin/rm -rf ../other → blocked', b('/usr/bin/rm -rf ../other'), 'deny')
  expect('fix 4: bash -c "rm -rf ../other" → blocked', b('bash -c "rm -rf ../other"'), 'deny')
  expect('fix 4: sh -c \'rm -rf ../other\' → blocked', b("sh -c 'rm -rf ../other'"), 'deny')
  expect('fix 4: bash -c "rm -rf dist" → allowed', b('bash -c "rm -rf dist"'), 'allow')
  expect('fix 4: pwsh -c "Remove-Item -Recurse -Force ..\\other" → blocked', b('pwsh -c "Remove-Item -Recurse -Force ..\\other"'), 'deny')
  expect('fix 4: powershell -Command "rm -r ..\\other" → blocked', ps('powershell -Command "rm -r ..\\other"'), 'deny')
  expect('fix 4: cmd /c "rmdir /s /q ..\\other" (one quoted string) → blocked', ps('cmd /c "rmdir /s /q ..\\other"'), 'deny')
  expect('fix 4: cmd //c rmdir //s //q dist (Git Bash) → allowed', b('cmd //c rmdir //s //q dist'), 'allow')
  expect('fix: rm -rf /c → blocked, names the C: drive', says(b('rm -rf /c'), /C: drive/), 'ok')
  expect('fix: rm -rf ../x with no cwd given → answers (no crash)', { result: /crash/i.test(JSON.stringify(runHook('guard-edits.mjs', { tool_name: 'Bash', tool_input: { command: 'rm -rf ../x' } }))) ? 'crash' : 'ok', message: '' }, 'ok')

  // F238 fix pass — GE12
  writeFileSync(join(proj, '.env.local'), 'A=1\n'); writeFileSync(join(proj, 'package.json'), '{}\n')
  expect('fix 5: Read .credentials.json → blocked', read(join(proj, '.claude', '.credentials.json')), 'deny')
  expect('fix 5: Read ~/.ssh/id_ed25519 → blocked', read(join(home, '.ssh', 'id_ed25519')), 'deny')
  expect('fix 5: Read id_rsa → blocked', read(join(proj, 'id_rsa')), 'deny')
  expect('fix 5: Read id_dsa → blocked', read(join(proj, 'id_dsa')), 'deny')
  expect('fix 5: Read id_rsa.pub → allowed (a public key)', read(join(proj, 'id_rsa.pub')), 'allow')
  expect('fix 5: Read .ENV (upper case) → blocked', read(join(proj, '.ENV')), 'deny')
  expect('fix 5: Read server.PEM → blocked', read(join(proj, 'server.PEM')), 'deny')
  expect('fix 5: cat .env* (glob, a .env.local is there) → blocked', b('cat .env*'), 'deny')
  expect('fix 5: cat .en? with no .env in the folder → allowed (the glob reads nothing secret)', b('cat .en?'), 'allow')
  writeFileSync(join(proj, '.env'), 'A=1\n')
  expect('fix 5: cat .en? with a .env there → blocked', b('cat .en?'), 'deny')
  expect('fix 5: cat nowhere/.env* (folder not there) → blocked (tested against the secret names)', b('cat nowhere/.env*'), 'deny')
  expect('fix 5: cat src/*.ts (glob, no secret there) → allowed', b('cat src/*.ts'), 'allow')
  expect('fix 5: source .env && echo $KEY → blocked', b('source .env && echo $KEY'), 'deny')
  expect('fix 5: . ./.env; env → blocked', b('. ./.env; env'), 'deny')
  expect('fix 5: /usr/bin/cat .env → blocked', b('/usr/bin/cat .env'), 'deny')
  expect('fix 5: bash -c \'cat .env\' → blocked', b("bash -c 'cat .env'"), 'deny')
  expect('fix 6: jq .env package.json (.env is the filter) → allowed', b('jq .env package.json'), 'allow')
  expect('fix 6: jq . secrets.json → blocked', b('jq . secrets.json'), 'deny')
  // 2026-12-01: a sed pattern with an unclosed [ (s/F239\[🔨 F239/…/) crashed GE12's glob reader — an unclosed [ is a literal
  const noCrash = got => (/rule crashed/.test(got.message) ? { result: 'crash', message: got.message } : got)
  expect('an unclosed [ in an argument (a sed pattern) → no crash, allowed', noCrash(b("sed -i 's/F239\\[x F239/F239[y F239/' ROADMAP.md")), 'allow')
  expect('.en[v] (a closed bracket glob) still finds .env → blocked', b('cat .en[v]'), 'deny')
  expect('fix 6: Read .env.production.example → allowed', read(join(proj, '.env.production.example')), 'allow')
  expect('fix 6: Read .env.EXAMPLE → allowed', read(join(proj, '.env.EXAMPLE')), 'allow')
  expect('fix 6: Read secrets.json.template → allowed', read(join(proj, 'secrets.json.template')), 'allow')

  // GE14 shell.wake-up-capped (2026-12-08, Muzzy "yes fix it"): a background wait with no `timeout` ≤ 20 min is refused
  // when it STARTS — before, only HC10 caught it, after the hand-off was written, so Muzzy read the message twice
  const bg = (cmd) => runHook('guard-edits.mjs', { cwd: proj, tool_name: 'Bash', tool_input: { command: cmd, run_in_background: true } })
  const bgPs = (cmd) => runHook('guard-edits.mjs', { cwd: proj, tool_name: 'PowerShell', tool_input: { command: cmd, run_in_background: true } })
  const loop = 'for i in $(seq 1 120); do [ -f done ] && exit 0; sleep 10; done'
  expect('GE14: a background counting loop with no timeout (what slipped) → blocked', bg(loop), 'deny')
  expect('GE14: …the refusal names the form that works', says(bg(loop), /timeout 1200/), 'ok')
  expect('GE14: an `until … sleep` wait with no timeout → blocked', bg('until [ -f done ]; do sleep 30; done'), 'deny')
  expect('GE14: a bare `sleep 600` in the background → blocked', bg('sleep 600'), 'deny')
  expect('GE14: PowerShell Start-Sleep loop in the background → blocked', bgPs('while (-not (Test-Path done)) { Start-Sleep 30 }'), 'deny')
  expect('GE14: `timeout 1200 bash -c "until …"` → allowed', bg("timeout 1200 bash -c 'until [ -f done ]; do sleep 30; done'"), 'allow')
  expect('GE14: `timeout 15m …` → allowed', bg("timeout 15m bash -c 'until [ -f done ]; do sleep 30; done'"), 'allow')
  expect('GE14: `timeout 2h …` (over 20 min) → blocked', bg("timeout 2h bash -c 'until [ -f done ]; do sleep 30; done'"), 'deny')
  expect('GE14: a background dev server (no wait in it) → allowed', bg('npm run dev -- --host'), 'allow')
  expect('GE14: the same loop in the foreground → allowed (it blocks the turn, not a wake-up)', b('until [ -f x ]; do sleep 1; done'), 'allow')
  expect('GE14: "sleep" only inside a commit message → allowed', bg('git commit -m "sleep until done"'), 'allow')
  expect("GE14: a watch on Muzzy's live session (.bmuz/journal.jsonl), no timeout → allowed (waits on him, not a helper)", bg('cd games/x && until [ -f .bmuz/journal.jsonl ]; do sleep 5; done'), 'allow')
  rmSync(root, { recursive: true, force: true })
}

function testFrozenFiles() {
  console.log('guard-edits — a file being extracted warns, never blocks (F114)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-frozen-'))
  const dev = join(root, 'dev')
  const fw = join(dev, 'framework')
  const game = join(dev, 'games', 'g')
  const other = join(dev, 'games', 'h')
  mkdirSync(join(fw, '.planning'), { recursive: true })
  for (const dir of [game, other]) mkdirSync(join(dir, 'src', 'engine'), { recursive: true })
  const entry = (id, status, game, file) => `## ${id} · rng\n- Status: ${status}\n- Game: ${game}\n- Commit: abc1234\n- Files: \`${file}\`\n- What it does: seeded random\n- Checks: \`npm run test\`\n- Added: 2026-10-24\n- Fixes while frozen: none\n`
  writeFileSync(join(fw, '.planning', 'extractions.md'), `# Extraction queue\n\n${entry('X01', 'building', 'games/g', 'src/engine/rng.ts')}\n${entry('X02', 'swapped in 1234abc', 'games/g', 'src/engine/old.ts')}`)
  const saved = { fw: process.env.BMUZ_FRAMEWORK, dev: process.env.BMUZ_DEV }
  process.env.BMUZ_FRAMEWORK = fw; process.env.BMUZ_DEV = dev
  const warns = (got, id) => ({ result: got.result === 'allow' && got.message.includes(`being extracted as ${id}`) && got.message.includes(`extract.mjs fix ${id}`) && /additionalContext/.test(got.message) ? 'warned' : got.result, message: got.message })
  const edit = (dir, file, tool = 'Edit') => runHook('guard-edits.mjs', { cwd: dir, tool_name: tool, tool_input: { file_path: join(dir, file) } })
  expect('Edit to a file in an open entry (X01 building) → allowed, with the "bug fixes only, log it" warning', warns(edit(game, 'src/engine/rng.ts'), 'X01'), 'warned')
  expect('…Write too', warns(edit(game, 'src/engine/rng.ts', 'Write'), 'X01'), 'warned')
  expect('…a shell write into it (sed -i) too', warns(runHook('guard-edits.mjs', bash(game, 'sed -i s/a/b/ src/engine/rng.ts')), 'X01'), 'warned')
  expect('…a relative path from inside the game\'s src/', warns(runHook('guard-edits.mjs', { cwd: join(game, 'src'), tool_name: 'Edit', tool_input: { file_path: 'engine/rng.ts' } }), 'X01'), 'warned')
  expect('another file in the same game → allowed quietly', edit(game, 'src/engine/shift.ts'), 'allow')
  const quiet = edit(game, 'src/engine/shift.ts')
  expect('…no warning text at all', { result: quiet.message === '' ? 'quiet' : 'said', message: quiet.message }, 'quiet')
  const otherGame = edit(other, 'src/engine/rng.ts')
  expect('the same path in ANOTHER game → no warning', { result: otherGame.message.includes('being extracted') ? 'warned' : otherGame.result, message: otherGame.message }, 'allow')
  const swapped = edit(game, 'src/engine/old.ts')
  expect('a swapped entry\'s file → no warning (it\'s finished)', { result: swapped.message.includes('being extracted') ? 'warned' : swapped.result, message: swapped.message }, 'allow')
  writeFileSync(join(fw, '.planning', 'extractions.md'), 'not a queue at all \u0000')
  expect('an unreadable / odd queue → allowed quietly, never a crash', edit(game, 'src/engine/rng.ts'), 'allow')
  rmSync(join(fw, '.planning', 'extractions.md'))
  expect('no queue file → allowed quietly', edit(game, 'src/engine/rng.ts'), 'allow')
  // a refusal still wins over the warning (kit copy rule)
  mkdirSync(join(game, 'src', 'audio'), { recursive: true }); writeFileSync(join(game, 'src', 'audio', 'VERSION'), '0.4.0\n')
  writeFileSync(join(fw, '.planning', 'extractions.md'), `# Extraction queue\n\n${entry('X03', 'queued', 'games/g', 'src/audio/engine.ts')}`)
  expect('a frozen file that is ALSO a module copy → still refused (rule 1 first)', edit(game, 'src/audio/engine.ts'), 'deny')
  // rule 1 knows any module copy, not only the built-in list: src/<x>/ or src/<x>/kit/ holding a VERSION (review)
  mkdirSync(join(game, 'src', 'random'), { recursive: true }); writeFileSync(join(game, 'src', 'random', 'VERSION'), '0.1.0\n')
  mkdirSync(join(game, 'src', 'dice', 'kit'), { recursive: true }); writeFileSync(join(game, 'src', 'dice', 'kit', 'VERSION'), '0.1.0\n')
  expect('a swapped-in module copy (src/random/ has a VERSION) → refused, points at framework/random/kit', edit(game, 'src/random/index.ts'), 'deny')
  expect('…a deeper file in it too', edit(game, 'src/random/lib/seed.ts'), 'deny')
  expect('…a src/<x>/kit/ copy (src/dice/kit/VERSION)', edit(game, 'src/dice/kit/roll.ts'), 'deny')
  expect('…but src/dice/ outside its kit/ is the game\'s own code → allowed', edit(game, 'src/dice/DiceScreen.tsx'), 'allow')
  expect('…a shell write into it (sed -i) → refused', runHook('guard-edits.mjs', bash(game, 'sed -i s/a/b/ src/random/index.ts')), 'deny')
  expect('a src/<x>/ with no VERSION (the game\'s own engine/) → allowed', edit(game, 'src/engine/shift.ts'), 'allow')
  mkdirSync(join(fw, 'random', 'kit'), { recursive: true }); writeFileSync(join(fw, 'random', 'kit', 'VERSION'), '0.1.0\n')
  expect('the framework\'s own module source → allowed', edit(fw, 'random/kit/index.ts'), 'allow')
  process.env.BMUZ_FRAMEWORK = saved.fw ?? ''; process.env.BMUZ_DEV = saved.dev ?? ''
  if (saved.fw === undefined) delete process.env.BMUZ_FRAMEWORK
  if (saved.dev === undefined) delete process.env.BMUZ_DEV
  rmSync(root, { recursive: true, force: true })
}


function testFiringLog() {
  console.log('the firing log — every answer a hook gives lands as one line (F181)')
  const root = mkdtempSync(join(tmpdir(), 'bmuz-firelog-'))
  const log = join(root, 'logs', 'bmuz-hooks.jsonl')
  const lines = (file = log) => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  const run = (script, input, env = {}, args = []) => spawnSync('node', [script, ...args], { input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, BMUZ_FIRE_LOG: log, ...env } })
  // a stand-in hook that answers the way it's told, through lib (its log name comes from its file name)
  const fake = join(root, 'fake-hook.mjs')
  const lib = JSON.stringify(new URL('./lib.mjs', import.meta.url).href)
  writeFileSync(fake, `import * as lib from ${lib}\nconst input = lib.readInput()\nconst [how, text] = process.argv.slice(2)\nif (how === 'stop') lib.stopVerdict('fake', input, text)\nelse if (how === 'context') lib.say({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } })\nelse if (how === 'session') lib.tellSession(text)\nelse lib[how](text)\n`)
  const project = join(root, 'my-game')
  mkdirSync(join(project, '.git'), { recursive: true }); mkdirSync(join(project, 'src'))
  const ways = [['deny', 'PreToolUse', 'deny'], ['ask', 'PreToolUse', 'ask'], ['tellClaude', 'PostToolUse', 'block'], ['stop', 'Stop', 'block'], ['context', 'PostToolUse', 'context']]
  for (const [how, event, kind] of ways) {
    const before = lines().length
    const out = run(fake, { cwd: join(project, 'src'), hook_event_name: event, session_id: `fire-${how}` }, {}, [how, `the ${how} reason`])
    const line = lines()[before] || {}
    expect(`${how} → one line: hook fake-hook, kind ${kind}, event ${event}, project = the git root's name, the reason, src live`,
      { result: lines().length === before + 1 && line.hook === 'fake-hook' && line.kind === kind && line.event === event && line.project === 'my-game' && line.text === `the ${how} reason` && line.src === 'live' && !isNaN(Date.parse(line.t)) && out.stdout.includes(`the ${how} reason`) ? 'logged' : 'missing', message: JSON.stringify(line) + out.stderr }, 'logged')
  }
  const before = lines().length
  run(fake, {}, {}, ['session', '🐞 2 new errors from players'])
  const said = lines()[before] || {}
  expect('a session-start note (tellSession) → kind context, event SessionStart', { result: said.kind === 'context' && said.event === 'SessionStart' && said.text?.startsWith('🐞') ? 'logged' : 'missing', message: JSON.stringify(said) }, 'logged')
  const long = run(fake, { cwd: project, hook_event_name: 'Stop' }, {}, ['tellClaude', 'x'.repeat(2000)])
  expect('a long reason → the line keeps the first 300 characters; the answer keeps it all', { result: lines().at(-1)?.text?.length === 300 && long.stdout.includes('x'.repeat(2000)) ? 'cut' : 'whole', message: '' }, 'cut')

  // real hooks, through lib
  const { root: repoRoot, repo } = makeRepo()
  const n = lines().length
  run(join(HOOKS, 'guard-git.mjs'), { cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git reset --hard' } })
  const g = lines()[n] || {}
  expect('guard-git refusing reset --hard → a deny line from guard-git', { result: g.hook === 'guard-git' && g.kind === 'deny' && g.project === 'repo' && /reset --hard/.test(g.text) ? 'logged' : 'missing', message: JSON.stringify(g) }, 'logged')
  run(join(HOOKS, 'guard-git.mjs'), { cwd: repo, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' } })
  run(join(HOOKS, 'session-moments.mjs'), { hook_event_name: 'UserPromptSubmit', session_id: 'fire-quiet', prompt: 'make the cards bigger' })
  expect('silent passes (git status, a plain message) → no line', { result: lines().length === n + 1 ? 'quiet' : 'logged', message: JSON.stringify(lines().slice(n + 1)) }, 'quiet')
  run(join(HOOKS, 'session-moments.mjs'), { hook_event_name: 'UserPromptSubmit', session_id: 'fire-bed', prompt: "ok I'm going to bed" })
  const m = lines().at(-1) || {}
  expect('session-moments telling Claude (going to bed) → a context line', { result: m.hook === 'session-moments' && m.kind === 'context' && m.event === 'UserPromptSubmit' ? 'logged' : 'missing', message: JSON.stringify(m) }, 'logged')
  // F187: a refusal whose SAME tool call then goes through within 2 minutes → a "waved" line (the removal pass's
  // "cried wolf" measure): GG13 refuses a stage commit without STATE; STATE staged elsewhere, the same command passes
  mkdirSync(join(repo, '.planning')); writeFileSync(join(repo, '.planning', 'STATE.md'), 'x\n'); sh(repo, 'add', '.'); sh(repo, 'commit', '-q', '-m', 'plan')
  const stage = { cwd: repo, session_id: 'fire-wave', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git commit -m "GDD: discover"' } }
  run(join(HOOKS, 'guard-git.mjs'), { ...stage, session_id: 'fire-other' }) // another session's refusal …
  run(join(HOOKS, 'guard-git.mjs'), stage)
  writeFileSync(join(repo, '.planning', 'STATE.md'), 'y\n'); sh(repo, 'add', '.')
  const w = lines().length
  run(join(HOOKS, 'guard-git.mjs'), { ...stage, tool_input: { command: 'git status' } }) // … and a different call don't count
  run(join(HOOKS, 'guard-git.mjs'), stage)
  const waved = lines().slice(w)
  expect('F187: GG13 refused a call, the same call then passed → one "waved" line naming GG13', { result: waved.length === 1 && waved[0].kind === 'waved' && waved[0].rule === 'GG13' ? 'logged' : 'missing', message: JSON.stringify(waved) }, 'logged')
  run(join(HOOKS, 'guard-git.mjs'), stage)
  expect('…passing again → no second line', { result: lines().length === w + 1 ? 'quiet' : 'logged', message: JSON.stringify(lines().slice(w + 1)) }, 'quiet')
  rmSync(repoRoot, { recursive: true, force: true })

  // logging never changes the answer
  const blocker = join(root, 'a-file'); writeFileSync(blocker, 'not a folder\n')
  const normal = run(fake, { hook_event_name: 'PreToolUse' }, {}, ['deny', 'same reason'])
  const broken = run(fake, { hook_event_name: 'PreToolUse' }, { BMUZ_FIRE_LOG: join(blocker, 'logs', 'x.jsonl') }, ['deny', 'same reason'])
  expect('an unwritable log path → the same answer, exit 0, nothing on stderr', { result: normal.stdout && broken.stdout === normal.stdout && broken.status === 0 && !broken.stderr ? 'same' : 'changed', message: `${broken.status} ${broken.stdout} ${broken.stderr}` }, 'same')

  // the size cap: over ~5 MB → it becomes bmuz-hooks.1.jsonl (replacing the old one) and a fresh file starts
  mkdirSync(join(root, 'logs'), { recursive: true })
  writeFileSync(log, `${JSON.stringify({ old: true })}\n`.repeat(400_000))
  writeFileSync(join(root, 'logs', 'bmuz-hooks.1.jsonl'), `${JSON.stringify({ older: true })}\n`)
  run(fake, { hook_event_name: 'PreToolUse' }, {}, ['deny', 'after the cap'])
  const rolled = lines(join(root, 'logs', 'bmuz-hooks.1.jsonl'))
  expect('a log over 5 MB → renamed to bmuz-hooks.1.jsonl, the new line starts a fresh file', { result: lines().length === 1 && lines()[0].text === 'after the cap' && rolled.length === 400_000 && rolled[0].old ? 'rolled' : 'not', message: `${lines().length} / ${rolled.length}` }, 'rolled')

  // only lib.mjs writes a hook's answer, so every answer is logged in one place
  const allowed = { // console.log in a person-facing command mode (a report in a terminal, not a hook answer)
    'plan-lint.mjs': 'node plan-lint.mjs <projectDir> prints its report', 'rule-kind.mjs': 'rule-kind.mjs --all prints its report',
    'sketch-lint.mjs': 'node sketch-lint.mjs <file> prints its report', 'smoke-pass.mjs': 'a command Claude runs, not a hook',
  }
  const direct = []
  for (const file of readdirSync(HOOKS).filter(f => f.endsWith('.mjs') && f !== 'lib.mjs' && f !== 'test-hooks.mjs')) {
    readFileSync(join(HOOKS, file), 'utf8').split('\n').forEach((line, i) => {
      if (/process\.(stdout|stderr)\.write|process\.exit\(2\)/.test(line) || (/console\.(log|error)\(/.test(line) && !allowed[file])) direct.push(`${file}:${i + 1}`)
    })
  }
  expect('no hook writes its answer itself (only lib.mjs does — so the log sees every answer)', { result: direct.length ? 'direct' : 'lib', message: direct.join(', ') }, 'lib')
  rmSync(root, { recursive: true, force: true })
}
// The rule runner's own tests (F184 — crash = loud, broken shared files, rule ids, --no-verify, git's commit step):
// tests/test-runner.mjs, run here so the whole suite covers them; its counts join this file's.
function testRunner() {
  const out = spawnSync('node', [join(HOOKS, 'tests', 'test-runner.mjs')], { encoding: 'utf8', timeout: 900_000 })
  process.stdout.write(out.stdout.replace(/\n\d+ passed, \d+ failed\n?$/, '\n'))
  const [, ok = '0', bad = '1'] = out.stdout.match(/(\d+) passed, (\d+) failed\s*$/) || []
  passed += Number(ok); failed += Number(bad)
  if (out.status && bad === '0') { failed++; console.log(`  ✗ tests/test-runner.mjs ended with ${out.status}: ${out.stderr.slice(0, 300)}`) }
}

const only = process.argv[2]
const suites = { runner: testRunner, 'fire-log': testFiringLog, 'guard-edits-frozen': testFrozenFiles, 'live-ping': testLivePing, 'crash-news': testCrashNews,'guard-git': testGuardGit, 'guard-git-safety': testGuardGitSafety, 'guard-git-replaces': testReplacesLine,'stop-cleanup': testStopCleanup, 'session-start': testSessionStartUpdates, 'commit-typecheck': testCommitTypecheck, 'live-push': testLivePush, 'stop-check-fast': testStopCheckFast, 'check-ui-edit': testCheckUiEdit, 'lint-edit': testLintEdit, 'handoff-check': testHandoffCheck, 'plan-lint': testPlanLint, 'session-moments': testSessionMoments, 'guard-edits': testGuardEdits, 'guard-edits-safety': testGuardEditsSafety,'stop-plan-check': testStopPlanCheck, 'stop-unsaved': testStopUnsaved, 'rule-kind': testRuleKind, 'sketch-lint': testSketchLint, 'session-start-notices': testSessionStartNotices, 'session-start-producer': testSessionStartProducer, 'checkup-done': testCheckupDone, 'qa-routine': testQaRoutine }
if (only && !suites[only]) { console.log(`✗ no suite "${only}" — the suites: ${Object.keys(suites).join(', ')}`); process.exit(1) } // a typo isn't "0 failed"
for (const [name, run] of Object.entries(suites)) if (!only || only === name) run()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
