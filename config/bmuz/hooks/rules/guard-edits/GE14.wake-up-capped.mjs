import { timeoutSeconds, WAKE_MAX_SECONDS, watchesMuzzy } from '../../lib.mjs'

// A wait = something that sleeps until later: sleep / Start-Sleep, alone or in an until / while / for loop.
const WAITS = /(^|[^\w-])(sleep|Start-Sleep)\b/i

export default {
  id: 'GE14',
  name: 'shell.wake-up-capped',
  what: 'Refuses a background wait (sleep / Start-Sleep, alone or in a loop, Bash or PowerShell with run_in_background) that isn\'t wrapped in `timeout N` of 20 minutes or less, naming the form that works. Foreground waits, background servers and words inside a commit message pass',
  why: 'Muzzy, 2026-12-08 ("is there a reason you double print like this? can it be avoided?" → "yes fix it"): a counting loop that did end in 20 minutes wasn\'t a shape HC10 reads, so HC10 sent a finished hand-off back AFTER he had read it, and he saw the message twice. Judged when the wait starts, nothing is ever sent back — and HC10 and this rule share one reader (lib timeoutSeconds), so they can\'t disagree',
  on: true,
  mode: 'block',
  tests: 'guard-edits',
  check({ shell, background }, { deny }) {
    if (!background) return
    // a commit message's words ("sleep until done") are not a wait
    const text = String(shell || '').replace(/\s-m\s+("(?:\\.|[^"\\])*"|'[^']*')/g, ' ')
    if (!WAITS.test(text)) return
    if (watchesMuzzy(text)) return // waits on Muzzy's live session, not on a helper (lib watchesMuzzy)
    const limit = timeoutSeconds(text)
    if (limit <= WAKE_MAX_SECONDS) return
    const mins = WAKE_MAX_SECONDS / 60
    deny(`Blocked: a background wait has to end on its own within ${mins} minutes, written so the hand-off check can read it (${limit === Infinity ? 'this one has no `timeout`' : `this one's timeout is ${Math.round(limit / 60)} min`}). Wrap it: \`timeout ${WAKE_MAX_SECONDS} bash -c 'until [ "$(git -C <repo> log -1 --format=%h)" != "<now>" ]; do sleep 30; done'\` — or use a Monitor that expires within ${WAKE_MAX_SECONDS} s. (Otherwise HC10 sends the finished hand-off back and Muzzy reads it twice.)`)
  },
}
