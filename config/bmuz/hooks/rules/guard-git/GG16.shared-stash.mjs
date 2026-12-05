import { git } from '../../lib.mjs'

export default {
  id: 'GG16',
  name: 'git.no-bare-stash-with-worktrees',
  what: 'While a repo has more than one worktree, refuses `git stash` / `git stash push` without a message and any `git stash pop` — names the tagged push + `apply <sha>` way instead. `stash list`, `show`, `apply`, `drop` and a push with -m pass',
  why: 'Worktrees share one stash list, so a bare pop can take another helper\'s entry (the B003 fixer 2026-12-01, the F241 builder 2026-12-05 — twice in a week)',
  on: true,
  rare: true, // a guard for something that should almost never happen: silence means it works
  mode: 'block',
  tests: 'guard-git-safety',
  check({ call }, { deny }) {
    if (call?.sub !== 'stash') return
    const [verb = 'push', ...rest] = call.args
    const named = rest.includes('-m') || rest.includes('--message') || rest.some(a => a.startsWith('--message='))
    const risky = verb === 'pop' || ((verb === 'push' || verb === 'save' || verb.startsWith('-')) && !named)
    if (!risky) return
    const trees = (git(call.dir, 'worktree', 'list', '--porcelain') || '').split('\n').filter(l => l.startsWith('worktree ')).length
    if (trees < 2) return
    deny(`Blocked: \`git stash${call.args.length ? ' ' + call.args.join(' ') : ''}\` while this repo has ${trees} worktrees. They share one stash list, so a bare stash or a pop can take another helper's entry. Instead: \`git stash push -u -m "<unique-tag>"\`, note its id from \`git stash list --format='%H %gs'\`, bring it back with \`git stash apply <id>\` (never pop), then drop that entry by its tag. Better still: a temporary WIP commit.`)
  },
}
