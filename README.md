# Krikbuzz Live

A dependency-free, full-stack live cricket match centre built with Node.js 18+ and native browser APIs. There is no build step; the core demo works without an external service, and an OpenAI-compatible LLM can be enabled for AI commentary, Q&A routing and chat moderation. The app includes the HTTP API, a WebSocket replay and fan-out hub, an endlessly running demo match, persistent storage, a responsive live scoreboard with commentary, predictions, a leaderboard, fan chat, grounded match Q&A, and a keyboard-accessible account flow.

## Run

```sh
npm start
```

Open `http://localhost:3000`. The simulator publishes one delivery every 2.5 seconds (set `TICK_MS` to change this).

Environment variables:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP listener port (default 3000). |
| `KRIKBUZZ_DATA` | Path to the store file (default `data/store.json`). Balls are kept beside it in `store-balls.jsonl`. |
| `KRIKBUZZ_SECRET` | Token-signing secret. **Required when `NODE_ENV=production`**; the server refuses to start without it. |
| `KRIKBUZZ_ADMIN_EMAIL` | The only email that receives the admin role on signup. Outside production it defaults to `admin@krikbuzz.live`; in production there is no default, so no admin exists until you set it. |
| `TICK_MS` | Milliseconds between deliveries (default 2500). |
| `GROQ_API_KEY` | Optional server-side LLM API key. Enables AI commentary, "Ask the match" routing and model-assisted chat moderation. Despite the variable name, it also accepts an OpenRouter API key when `GROQ_BASE_URL` is set accordingly. |
| `GROQ_MODEL` | Model name (default `llama-3.1-8b-instant`). |
| `GROQ_BASE_URL` | OpenAI-compatible base URL (default `https://api.groq.com/openai/v1`; for OpenRouter use `https://openrouter.ai/api/v1`). Tests point this at a local stub. |
| `LLM_TIMEOUT_MS` | Model call timeout (default 1500). Commentary runs in the background and never delays ball delivery. |

To enable AI commentary, set the LLM variables in the server environment (never in browser code or a committed file). For OpenRouter, use the OpenRouter key, `GROQ_BASE_URL=https://openrouter.ai/api/v1`, and a model available to your account as `GROQ_MODEL`, then restart the server. For example, in a Bash shell:

```sh
export GROQ_API_KEY="your-openrouter-api-key"
export GROQ_BASE_URL="https://openrouter.ai/api/v1"
export GROQ_MODEL="your-openrouter-model-id"
npm start
```

Without these settings, the app continues with deterministic fallback commentary. Never commit the key.

## Tests

```sh
npm test          # unit, Q&A/moderation and contract tests (41 tests)
npm run load      # 50 WebSocket fans; checks gap-free delivery and latency
```

- `test/unit.test.js` (14) covers the match rules: ball generation, extras, overs, scoring, predictions, commentary, keyword answers and moderation rules.
- `test/qa.test.js` (9) covers model routing against a local stub: valid routes, bad output, unknown players, failures, timeouts, the no-key path and model moderation.
- `test/contract.test.js` (12) starts the real server with a 200 ms ball clock and checks the HTTP contract, the WebSocket replay and latency, predictions, chat limits, admin rules, forged tokens and restart durability.
- `scripts/load.js` starts the server and connects N fans. The last run (50 fans, 200 ms ball clock, 15 s) had every delivery reach every fan, in order, with p99 latency 10 ms and a 2 ms spread between fans. The default 2.5 s clock was also run and passed. These are single-machine numbers, not a measurement across networks.

## API contract

`GET /api/health` returns `{ "status": "ok" }`. `POST /api/auth/signup` accepts `{ "email", "password", "name" }`, and `POST /api/auth/login` accepts `{ "email", "password" }`. Both return `{ "token", "user" }`. Send the token as `Authorization: Bearer <token>`. Logins and signups are limited to 10 attempts per email per minute.

Public reads need no token: `GET /api/matches`, `GET /api/matches/demo/balls?since=<seq>`, `GET /api/matches/demo/leaderboard` and `GET /api/matches/demo/chat`. `balls` returns every retained delivery with `seq` greater than `since`, in ascending order, plus the current score.

`WS /ws?matchId=demo&since=<seq>` replays every ball after `seq` in order, then sends the current score, then streams live `{ "type": "ball", "seq": ... }`, `score`, `chat` and `leaderboard` messages. Every ball is written to all connected clients in one pass, so fans on the same match see it at the same time. A client that falls too far behind is disconnected and recovers by reconnecting with its last processed `seq`. Clients should discard any ball whose `seq` they have already processed.

`POST /api/matches/demo/predictions` accepts `{ "innings": 1, "over": N, "bucket": 0 }`. Bucket 0, 1 and 2 mean 0â€“5, 6â€“10 and 11+ runs. A prediction is accepted only for the **next** over, which is the over after the latest delivery. It locks as soon as that over's first ball arrives: later attempts return 409. One prediction per signed-in user per over is allowed; a second returns 409. When the over completes, the correct bucket scores 10, an adjacent bucket scores 3, and anything else scores 0. The leaderboard is then broadcast live.

`POST /api/matches/demo/chat` accepts `{ "text" }` (1â€“300 characters). Each account may post five messages per ten seconds, and the sixth returns 429. Messages that fail moderation return 422. `POST /api/matches/demo/ask` accepts `{ "question" }`, requires sign-in, and answers from recorded deliveries (see below). `POST /api/matches/demo/simulate` is admin-only and produces one extra delivery.

## AI features and guardrails

**Commentary.** The server first stores and broadcasts each delivery with deterministic, grounded fallback commentary. If `GROQ_API_KEY` is configured, it then requests one short AI line asynchronously using only that delivery's fields; the response is checked for a single short line without digits, appended to a commentary log, and broadcast as a `commentary` WebSocket event. A slow/unavailable model never blocks the live feed, and invalid/missing output leaves the fallback in place. The browser updates the matching ball when the AI line arrives. On reconnect, both the balls API and WebSocket replay include any saved AI line. LLM output is probabilistic, so prompt/format checks reduceâ€”but cannot eliminateâ€”hallucinations. Without a key, fallback commentary is used.

**Ask the match.** The answer always comes from recorded deliveries. When `GROQ_API_KEY` is set, the model reads the question and picks one data tool, such as a named batter's runs, a bowler's wickets, the top scorer or the run rate, with a player name taken from the match data. The server checks that choice against the list of tools and players, then builds the sentence itself from the computed figures. The model never writes an answer or a number. If the model is missing, slow, returns something invalid, or names a player who is not in the data, the keyword router answers instead. Questions outside the match data get an explicit refusal. A model may refuse a question the keywords could have answered; that is accepted as a trade-off. Ask requests are limited to 10 per user per minute.

**Moderation.** Chat moderation has two layers. The first is always on: it normalises leetspeak, stretched letters and spacing (so "f u c k" and "fuuuck" are caught) and matches abuse terms. The second is optional: when `GROQ_API_KEY` is set, the message is also classified by the model with a timeout. A message the rules block is rejected without a model call. If the model is unavailable or unclear, the rule result stands, so chat keeps working. The model call is tested against a local stub, not a live Groq endpoint, since no key was available. Treat the moderation as a demonstration, not a production abuse classifier.

## Production notes

Storage is an append-only ball log, an append-only AI commentary log, plus a small JSON file for users, chat and predictions. Every ball is kept in memory, at roughly 350 bytes each, so memory grows by about 12 MB per day at the default tick rate. This is fine for a demo but should be bounded before a long-running deployment.

The app is a single process. Fan-out uses in-process sockets, so it does not scale across instances. Before serving real traffic you would need: PostgreSQL in place of the file store, a shared Redis pub/sub for fan-out across instances, TLS in front of both the API and WebSocket, rotating and revocable sessions, rate limits on login by IP as well as by email, an asynchronous moderation service with a clear fail-closed policy, and monitoring of per-client delivery lag. Innings summaries and push notifications are not implemented.

What breaks first at 100,000 fans is the single process and its socket set: every delivery is written to every socket from one event loop, and the in-memory ball history and per-request filters grow with match length. Those are the first things to move out of process.

## Test Login

Create a fan account using the Signup option.

Suggested demo credentials:
- Email: fan@example.com
- Password: DemoFan@123

Register this account before attempting to log in.
These are demo credentials, not private credentials.

## Feature Status

| Feature | Status |
|---|---|
| Authentication and authorization | Automated tests passed |
| Live scoreboard | Working locally |
| Ball-by-ball feed | Working locally |
| Persistent storage | Automated tests passed |
| WebSocket replay | Automated tests passed |
| Predictions and leaderboard | Automated tests passed |
| Fan chat and rate limiting | Automated tests passed |
| AI commentary | Implemented; live provider verification pending |
| AI moderation | Implemented; live provider verification pending |
| Ask the Match | Automated tests passed |
| Responsive UI | Manual verification pending |
| Redis pub/sub | Not implemented |
| AI innings summary | Not implemented |
| Push notifications | Not implemented |

## AI Usage Log

| AI feature | Purpose | Validation |
|---|---|---|
| Commentary | Generate short ball commentary | Local model stub tests |
| Match Q&A | Select data-backed answer tools | Local model stub tests |
| Moderation | Classify abusive messages | Local model stub tests |

The application uses an optional OpenAI-compatible LLM.
API keys are configured through server environment variables.
Deterministic fallback logic is available when the model fails.

Development assistance: ChatGPT was used for project review,
troubleshooting and documentation assistance.

## Latest Test Results

- Total tests: 41
- Passed: 41
- Failed: 0

Live provider verification and production deployment
are separate from automated testing.

## Environment Setup

See .env.example for example configuration variables.
Set these variables in the server environment before startup.
Never commit real API keys or signing secrets.



