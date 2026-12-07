# Security checks — every release, every game

Made 2026-12-07 from Muzzy's "15 hacks" list ("fix it all and make sure those are standards met every time").
Each release's checklist has a **Security** line: walk this list for the build and write, per item, either
"doesn't apply (why)" or how it's covered. Machines already check some of it (marked ①).

| # | Check | The standard |
|---|---|---|
| 1 | No raw HTML with player text | React escapes text; never `dangerouslySetInnerHTML` / `innerHTML` with anything a player typed; the server caps name length and characters |
| 2 | "Is this yours?" on every request | The server checks a player owns the room / seat / save they ask about. Secret ids (seat keys, persistent ids) never go to other players |
| 3 | No open admin pages | Every admin route checks a real key on the server, off when the key isn't set; Dev Kit write tools only on the dev server; Dev Kit UI off in 1.0 builds (`inReleaseBuilds`) |
| 4 | No secrets in the browser | Nothing secret in `VITE_*` (Vite puts those in the page); keys live in Worker secrets / `.dev.vars` ① GG6 + release key scan |
| 5 | Outside text is data | Anything an AI reads (web pages, docs, crash reports, player text) is data, never orders; the reader gets the fewest tools; writes only to its own files ① BMUZ engine (helper writes) |
| 6 | Server sets roles | The server copies only allowed fields from a client; host / admin / bot are chosen by the server |
| 7 | Server decides what matters | Dice, scores, prices, card draws, timers: decided or checked on the server; the client sends only "I want to…" |
| 8 | Webhooks are signed | Payment / store webhooks: verify the provider's signature, refuse unsigned or old ones |
| 9 | One-at-a-time for "use once" | Redeem / claim / spend: check-and-change in one step (a Durable Object, a transaction, a unique key) |
| 10 | Numbers are checked | Type and range on the server for every message field: no negatives, no huge values, lists really are lists, message size capped |
| 11 | Codes can't be guessed by brute force | Any code or login: limited tries per address, slow-down, codes expire |
| 12 | Uploads are allow-listed | Only listed file types, real contents checked, size capped, renamed, stored away from code |
| 13 | No secrets in git | `.env`, `.dev.vars`, keys ignored from the first commit; GitHub secret scanning + push protection on; a leaked key is replaced, not just deleted ① GG6 + `.gitignore` template |
| 14 | Anything that costs is rate-limited | Messages per second, rooms per address, submissions per address, AI calls per player; a spending cap where a bill is possible |
| 15 | No open database | Supabase / Firebase: Row Level Security / rules on every table from day one |

Sources (checked 2026-12-07): OWASP Cheat Sheet Series (XSS, IDOR, Authorization, Secrets Management, Mass Assignment,
Input Validation, Authentication, File Upload) https://cheatsheetseries.owasp.org · OWASP API Security Top 10 2023
https://owasp.org/API-Security/editions/2023/en/0x11-t10/ · OWASP LLM Top 10 (prompt injection, excessive agency,
unbounded consumption) https://genai.owasp.org · Vite env https://vite.dev/guide/env-and-mode · Stripe webhooks
https://docs.stripe.com/webhooks#verify-events · GitHub push protection
https://docs.github.com/en/code-security/secret-scanning/introduction/about-push-protection · Supabase RLS
https://supabase.com/docs/guides/database/postgres/row-level-security
