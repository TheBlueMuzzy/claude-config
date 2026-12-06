// (2026-12-06) the framework's sprint 67 ran a month with 25 features and its SPRINT.md reached 349 KB (~90k tokens on
// every full read): the builders' Notes and the dated work log were never archived because the sprint never closed
const SPRINT_MAX = 200000

export default {
  id: 'PL33',
  name: 'plan.sprint-size',
  what: `SPRINT.md stays under ~${SPRINT_MAX / 1000} KB`,
  why: 'Every /sprint and /develop reads it whole: the framework\'s grew to 349 KB (~90k tokens) when a sprint ran a month and its notes were never archived (2026-12-06)',
  on: true,
  mode: 'block',
  tests: 'plan-lint',
  check({ text, add }) {
    if (text && text.length > SPRINT_MAX) add('SPRINT.md', null, `SPRINT.md is ${Math.round(text.length / 1000)} KB — keep it under ~${SPRINT_MAX / 1000} KB (it's read whole): close the sprint (archive-sprint), or move finished features' Notes and the dated work log to .planning/archive/sprints/sprint-NN-notes.md, keeping tasks, Check/Checked lines and open Ask Muzzy questions`)
  },
}
