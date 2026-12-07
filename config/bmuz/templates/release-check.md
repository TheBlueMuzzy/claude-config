# Release check — STAGE
<!-- F83: an alpha / beta / 1.0 release is refused until every line for its stage is filled in and ticked.
     Lives at .planning/archive/release-checks/<stage>.md (one per stage — alpha.md, beta.md, 1.0.md).
     Fill the <…> part in plain words, then tick it: "- [x] Devices: iPhone 13 (Safari), Pixel 7 (Chrome), PC (Chrome)".
     A line in brackets [beta+] / [1.0] only counts from that stage on — leave it unticked before then. -->

- [ ] Devices: <every phone, tablet and computer it was played on, with the browser — at least one phone and one computer>
- [ ] Phone sizes: <a small phone (≈ 360 wide) and a big one, held both ways — nothing cut off or overlapping>
- [ ] First-time player: <who played it for the first time, and that they finished a game without anyone explaining>
- [ ] What they got stuck on: <what that player tripped on, and what was done about it (or "nothing")>
- [ ] Sound and settings: <played with sound on and off; volume, reduce motion and every Settings row tried>
- [ ] Store page: <where the store page / itch page is, and that its screenshots were retaken after the last stage>
- [ ] Privacy and age rating: <TDD §7 says what the game collects and stores for this platform, the privacy note link works, the age rating chosen>
- [ ] Security: <the 15 checks in ~/.claude/references/security-checks.md walked for this build — per number, "doesn't apply (why)" or how it's covered>
- [ ] Credits: <the Credits screen shows every 🟡 credit and the open-source licences link>
- [ ] [beta+] No stand-in art: <every picture, sound and font is the real one — none marked stand-in in credits.json, no (stand-in) tasks left>
- [ ] [beta+] Bugs: <no open P0 or P1, and every P2 left is in the patch notes' Known issues>
- [ ] [1.0] Name check: <the name searched in the app stores, Steam, itch and a trademark search (USPTO / EUIPO) — no clash>
- [ ] [1.0] Press kit: <link to the press kit: short and long description, logo, 5+ screenshots, a trailer or GIF, contact>
