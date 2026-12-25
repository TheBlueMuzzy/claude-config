# Muzzy's Project Hub
> Synced between machines via the claude-config repo (`HUB.md` there → `setup.sh` copies it to `~/Documents/dev/HUB.md`). Edit it on either machine, then copy it back into `~/.claude-config/` and push.

All code projects live here: `C:\Users\Muzzy\Documents\dev\`
**One project = one folder = one GitHub repo.** Everything for a project (code, art, design docs) is inside its folder.

## Games — `dev\games\`

| Game | GitHub | Play |
|---|---|---|
| doomdial-original | [doomdial-original](https://github.com/TheBlueMuzzy/doomdial-original) (private) | — |
| escape-pod-scramble | [EscapePodScramble](https://github.com/thebluemuzzy/EscapePodScramble) | — |
| glyphtender | [glyphtender](https://github.com/TheBlueMuzzy/glyphtender) (web remake, alpha 2026-09-30) | [play](https://thebluemuzzy.github.io/glyphtender/) |
| glyphtender-original | [glyphtender-original](https://github.com/TheBlueMuzzy/glyphtender-original) (Unity, read-only reference) | — |
| goops | [GOOPS](https://github.com/TheBlueMuzzy/GOOPS) | [play](https://thebluemuzzy.github.io/GOOPS/) |
| roll-better | [roll-better](https://github.com/TheBlueMuzzy/roll-better) | [play](https://thebluemuzzy.github.io/roll-better/) |
| windchime | [WindChime](https://github.com/TheBlueMuzzy/WindChime) | [play](https://thebluemuzzy.github.io/WindChime/) |

## Framework — `dev\framework\`

| Framework | GitHub | What |
|---|---|---|
| framework | [framework](https://github.com/TheBlueMuzzy/framework) (private) | Reusable game modules — first: game UI kit |
| bmuz (`dev\bmuz\`) | [bmuz](https://github.com/TheBlueMuzzy/bmuz) (old Feb version archived as bmuz-v0) | BMUZ engine: the game-making process as a Claude Code plugin (plan lives in framework) |

## Apps — `dev\apps\`

| App | GitHub | Open |
|---|---|---|
| mi-slides | [MI-Slides](https://github.com/TheBlueMuzzy/MI-Slides) | [open](https://thebluemuzzy.github.io/MI-Slides/) |
| my-first-baby | [my-first-baby](https://github.com/TheBlueMuzzy/my-first-baby) | [open](https://thebluemuzzy.github.io/my-first-baby/) |
| feedly-to-discord | [feedly-to-discord](https://github.com/TheBlueMuzzy/feedly-to-discord) | posts to private Discord #feedly-* channels (no page) |
| illustrator-color-kit | [illustrator-color-kit](https://github.com/TheBlueMuzzy/illustrator-color-kit) (private) | Illustrator: Pantone C library, closest-Pantone script, Card / 2k Frame presets — Muzzy calls it "the Pantone project / Pantone github"; new computer → README "Setting up on another computer" — STATE.md |

## Research — `dev\research\`
| mahjong | [mahjong-research](https://github.com/TheBlueMuzzy/mahjong-research) (private) |
|---|---|
| dawngate | [dawngate-research](https://github.com/TheBlueMuzzy/dawngate-research) (private) — game data + best Hunter (jungle) loadouts/builds |

## Collabs — `dev\collabs\` (other people's repos)
| joust-because | [JoustBecause](https://github.com/ShermanMeredith/JoustBecause) — with Sherman Meredith, Unreal 5.3 |
|---|---|

## How it works

- **Laptop ↔ desktop:** each machine has its own `dev\` folder. **Pull** when you sit down, **commit + push** when you get up. (Claude does this automatically.)
- **Backups:** GitHub (everything pushed) + Veeam nightly on the desktop.
- **Finished builds** (apk, exe) go in the repo's **GitHub Releases**, not in the code.
- **Very big art files** use Git LFS (already installed) — switched on per project when needed.
- **Google Docs/Sheets** can't leave Google — they stay in Drive, and the project notes where they are.
- **Board games are separate.** They stay in Google Drive `Boardgames\` (not code, no git). A digital version of a board game is its own project here.
- **Never put code projects in Google Drive** — sync corrupts git (it happened to an old DoomDial copy).
- Repos are **public** by default (free GitHub Pages needs it).
- **No itch.io / store posts yet** (Muzzy 2026-11-01): games go out on GitHub Pages only. Store pages wait for one big release, after a handful of games are through and the framework + BMUZ updates are brought back into them. Release.mjs still saves the itch text, but don't ask Muzzy to paste devlogs until then.

## New project checklist
1. Create `dev\games\<name>` (lowercase-with-dashes) + git + GitHub repo
2. Add a row to this file

## 📌 Machine to-do (Claude: do the list for THIS machine, tick each item, then delete the section once it's all ticked — and sync HUB.md back via /save. When a plan changes on one machine and makes the other machine's item pointless (a test run dropped, a step replaced), edit that item here the same day — 2026-12-24: the laptop was sent to play Sirius 2 weeks after it was shelved)

### Laptop (user joebr) — added 2026-09-30 from the PC
- [x] 1. `cd ~/.claude-config && git pull && bash setup.sh` — brings this HUB.md, the /save config-sync check, and the PC's latest global setup (you've done this if you're reading this file on the laptop).
- [x] 2. `~/Documents/dev/games/glyphtender`: `git fetch --prune && git checkout main && git pull`, then delete the local `dev/alpha` branch (merged into main and deleted on GitHub; alpha v0.1.0 is released from main — live at https://thebluemuzzy.github.io/glyphtender/).
- [x] 3. Clone `TheBlueMuzzy/glyphtender-original` into `~/Documents/dev/games/glyphtender-original` (read-only Unity reference; the AI source is on branch `festive-booth`).
- [x] 4. ~~Obsidian: follow `~/.claude/config/bmuz/OBSIDIAN.md` "Fast way (second machine)" — close Obsidian, copy `~/.claude-config/config/bmuz/obsidian-vault/` into `~/Documents/dev/.obsidian/`, reopen, Open folder as vault → `~/Documents/dev`.~~ → SKIPPED (Muzzy 2026-12-24): no Obsidian on the laptop.
- [x] 5. Ask Muzzy about `C:\Users\joebr\dev` (mmb-clip-voting, truth-or-chairs-buzzer): are they on GitHub, and should they move into `~/Documents/dev` and get rows in this file? → Muzzy 2026-12-24: no, old and not useful — leave them.
- [x] 7. (added 2026-10-19, framework F85) Upgrade npm so the 7-day wait on brand-new package versions (`min-release-age=7` in each project's `.npmrc`) works: `npm install -g npm@11.21.0` (or the newest npm 11 at least a week old — `npm view npm time --json`). Check: `npm --version` → 11.21.0, and `npm config get min-release-age` prints `null` (known setting), not `undefined`.
- [x] 8. (added 2026-11-19, for Muzzy's trip) Pull `~/Documents/dev/bmuz` and `~/Documents/dev/framework` (both on branch `dev/bmuz-1-0`), then install the BMUZ plugin: framework F212 — BMUZ plugin on both machines, task 4 ("the same install line" as the PC; find it in framework's SPRINT F212 Notes). Check: `claude plugin list` shows bmuz.
- [x] 9. (added 2026-11-19) Clone `TheBlueMuzzy/sirius-smugglers-bmuz-test` (private) into `~/Documents/dev/games/sirius-smugglers-bmuz-test`. It's Muzzy's BMUZ test run, paused in Design at the S02 sketch question, for F236 — BMUZ hands back with a card task 6 (his live look).
- [x] 10. ~~Then, in a NEW window in that folder: `bmuz go` — Muzzy plays the sketches with the new cards (~20 min). If the run complains about paths from the PC (C:\Users\Muzzy\…), say so plainly and run `bmuz doctor` before anything else.~~ → DROPPED (Muzzy 2026-12-24): Sirius is shelved; BMUZ restarts from scratch with Doom Dial (framework STATE 2026-12-08). Note: games/doom-dial-bmuz-test is PC-only, no GitHub remote yet.
- [ ] 12. ⏸ WAITING ON THE PC (2026-12-24): Creative Cloud *file* sync doesn't exist on this Adobe account (only Libraries sync), and assets.adobe.com has no `Pantone.ai` / `Pantone Pastels & Neons.ai` — the Creative Cloud Files route can't work. Done so far: color kit pulled, the "Pantone" CC Library synced. Waiting for the PC item below; then pull the kit and run the installer (from the repo copy). Was: (added 2026-12-22) Pantone in Illustrator: clone/pull `TheBlueMuzzy/illustrator-color-kit` into `~/Documents/dev/apps/illustrator-color-kit`. Check `~/Creative Cloud Files*/Illustrator Pantone/` holds `Pantone.ai` + `Pantone Pastels & Neons.ai` (synced from the PC). Close Illustrator; in an ADMIN PowerShell run `powershell -ExecutionPolicy Bypass -File scripts\install-on-this-machine.ps1` (copies both libraries into Illustrator's Swatches folder + the matcher into File > Scripts). Check: Window > Swatch Libraries > User Defined shows both. The Creative Cloud Library "Pantone" syncs by itself (same Adobe account). Optional, ask Muzzy: Card / 2k Frame presets (`scripts/add-card-and-2k-presets.py`, see the project's STATE).
- [x] 11. (added 2026-12-01, at the next milestone install) `npm install -g typescript-language-server typescript` — the typescript-lsp plugin's server (PC got 6.1.0 today; without it every session warns "typescript-language-server wasn't found").
- [x] 6. (added 2026-10-19) Only when the laptop needs to run the BMUZ skill tests: install Ubuntu in WSL2 (`wsl --install -d Ubuntu`), then Node 22, Claude Code (log in once), bubblewrap + socat — same as the PC (framework SPRINT 08 Notes, "F71 status"). Recipe: `~/.claude/config/bmuz/evals/README.md`. → DONE 2026-12-24: Ubuntu (user muzzy), Node v22.24.0, Claude Code 2.1.358 logged in, bubblewrap + socat; test-skills Ubuntu check passes.

### PC (user Muzzy) — added 2026-12-24 from the laptop
- [ ] 1. illustrator-color-kit: commit `Pantone.ai` + `Pantone Pastels & Neons.ai` into the (private) repo, e.g. `libraries/`, and point `scripts/install-on-this-machine.ps1` + README at that folder instead of `Creative Cloud Files\Illustrator Pantone\`. Why: the Adobe account has no Creative Cloud *file* sync (only Libraries), so the laptop never got them (laptop item 12). Then push.
