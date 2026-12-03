# Book Club Vote

Pick the next book. Anyone can start a vote with a closing time and a list of books
(title, summary, why, who submitted it). By default everyone gets **10 votes**, at most **5 per book**, spread over at least **3 books**
(each vote can set its own numbers, which lock once anyone has voted),
and **can't vote for their own book**. Results stay hidden until you've voted, and lock
when the deadline hits.

No logins — you pick your name (or add yourself) when you open the page.

## Run it

Needs Node 18+. No dependencies to install.

```bash
npm start          # http://localhost:3000
npm run dev        # same, restarts on file changes
```

`PORT` and `DATA_DIR` env vars are optional. Data is saved to `data/db.json`
(git-ignored). Delete that file to start over; it's re-created with the default members.

## How it works

- `server.js` — tiny HTTP server + JSON API. All voting rules are enforced here.
- `public/index.html` — the whole UI (plain HTML/JS, hash routing).

| Rule | Where it's enforced |
| --- | --- |
| Exactly the vote's total (default 10; less if there aren't enough eligible books) | `POST /api/polls/:id/ballot` |
| ≤ max per book (default 5), none on your own | same |
| Spread over at least the minimum books (default 3, or all eligible books if fewer) | same |
| One ballot per person, final once submitted | same |
| Results hidden until you vote | `view()` strips `results` from the response |
| Who-voted-for-what only after close | `view()` only includes `ballots` when closed |
| No votes or edits after the deadline | ballot + `PUT` return 409 |

Your identity is sent as an `X-Member` header. It's trust-based — fine for friends,
not for anything with stakes.

## Deploying

Live at https://bookclub.reuter.casa, served by a Cloudflare Worker (`wrangler.jsonc`):
`public/` is served as static assets and `/api/*` goes to `worker/index.js`, a port of
`server.js` that keeps all data (members and polls) as one JSON value in a single
Durable Object (`Club`). Change the voting rules in both files.

```bash
npm install
npm run dev        # Worker locally at http://localhost:3000 (data in .wrangler/)
npm run deploy     # wrangler deploy
```
