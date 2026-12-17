# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

MUFF.ai — an agentic fantasy-football league companion. A Claude agent answers league questions over MCP tools, and an autonomous Tuesday digest recaps the week for the league's WhatsApp group. The repo doubles as a CCA-F study project: design docs in `docs/` record *why* each decision was made, and changes should keep those docs truthful.

## Commands

There is no build step: TypeScript runs directly via `node --experimental-strip-types` (Node ≥ 20). Only Lambda deploys bundle (esbuild, inside the `infra/*.sh` scripts). Most scripts load env from `.env` via `--env-file`, not the shell.

```bash
npm run build          # typecheck (tsc --noEmit) — covers src/, scripts/ and test/
npm run test           # unit tests via node:test (no framework dep): process seams and pure derivations (outbox, RAG, site, playoffs)
npm run smoke          # Yahoo client smoke test
npm run mcp            # MCP server over stdio
npm run mcp:http       # exact Lambda code path, locally on :3939
npm run agent          # interactive agent REPL (Agent SDK)
npm run digest         # Tuesday digest; -- --week N for a specific week, -- --send to deliver
npm run awards         # season awards from the run archive; -- --send queues WhatsApp + publishes to the site, -- --season YYYY
npm run eval           # score fixtures/golden set; -- --live also runs the real model
npm run rag:build      # rebuild the league-history index (rag/{chunks,index}.json) from the run archive in the store
npm run rag:search     # query it from the CLI: -- [--k N] "question"
npm run scout          # private free-agent scout: rank available players vs my roster; -- --send DMs the admin chat, -- --week N, -- --open
npm run site:snapshot  # build the league site's season snapshot (site/season.json) into the store
npm run site:dev       # bundle web/ and preview the league site on :4173 from the local snapshot
npm run site:bundle    # dist/site/ — the static files to upload (never season.json)
npm run fixture:validate <path>  # manual weekly fixture: schema + cross-checks + derived facts; -- --prev <last week> for exact deltas
npm run fixture:upload <path>    # validate again, stamp source.ingested_at, write fixtures/weekly/<season>-wNN.json to the store (HISTORY_BUCKET or data/); refuses on any error
npm run runs           # browse the digest run archive; -- --pull copies records to data/runs/
npm run auth           # Yahoo OAuth bootstrap (writes .tokens.json)
npm run telegram:chats # list chats the bot has seen, to find TELEGRAM_ADMIN_CHAT_ID
npm run whatsapp       # WhatsApp sender daemon: keeps the linked-device session up, drains the outbox every 60 s
npm run whatsapp:once  # connect, post whatever is pending, exit (manual Tuesday fallback)
npm run whatsapp:groups # print group JIDs to pick WA_GROUP_JID
npm run deploy         # MCP server → Lambda + API Gateway (idempotent)
npm run deploy:digest  # scheduled digest Lambda
npm run deploy:sync    # Sleeper players daily sync Lambda
npm run verify:remote  # end-to-end check of the deployed MCP endpoint
```

End-to-end MCP verification over real stdio (works for either provider):

```bash
FANTASY_PROVIDER=sleeper SLEEPER_LEAGUE_ID=<id> node --experimental-strip-types scripts/mcp-verify.ts
```

Unit tests use Node's built-in `node:test` runner (`test/*.test.ts`, run with `npm test`); they are few and cover process seams. Everything else is verified by `npm run build` + the smoke/verify/eval scripts above.

## Architecture

Three consumers sit on one provider-blind data layer:

- **Provider seam — `src/mcp/data.ts`** is the *only* file that knows more than one fantasy backend exists. `FANTASY_PROVIDER=yahoo|sleeper|fixture` picks `yahoo-data.ts`, `sleeper-data.ts` or `fixture-data.ts` at startup; the re-export is typed `typeof yahoo`, so the Yahoo module's signatures ARE the provider contract and the compiler proves the others implement it. Everything above this file (tools, digest, evals) must stay provider-blind — never import a `*-data` module directly from consumers. `fixture` is the human-in-the-loop degraded mode (MUFF-50/58): it serves hand-transcribed weeks from the store at `fixtures/weekly/<season>-wNN.json` (no "latest" pointer — the newest key is the latest week) and refuses `get_roster`/`get_matchup`. `data.ts` also exports `getProvenance(week)`; every `WeekFacts` carries `provenance` (`source: yahoo|sleeper|manual|synthetic`, plus who/when for manual), which is archived and logged but stripped before the model sees the facts.
- **MCP server** — `src/mcp/build-server.ts` defines five read-only tools (`get_roster`, `get_matchup`, `get_standings`, `get_transactions`, `get_week_results`) shared by two transports: stdio (`server.ts`) and stateless Streamable HTTP on Lambda behind API Gateway (`lambda.ts` + `http.ts`, static bearer token, sessions disabled, JSON response mode). Tool contracts live in `docs/mcp-tools.md`. Claude Code itself connects to the stdio server through the committed project-scope `.mcp.json` (`${VAR:-default}` expansion, no literals; each user approves it once) — see the "Connecting from Claude Code" section of that doc before adding env keys there, because `.mcp.json` `env` beats `--env-file=.env`.
- **Interactive agent** — `src/agent/` on the Claude Agent SDK; the MCP server is its entire tool surface (all built-ins disallowed, which is what makes `bypassPermissions` safe — revisit if write tools ever appear). `pickModel()` tiers Haiku/Sonnet as a cost lever, not a router. It runs as a REPL (`npm run agent`); the Telegram command bot that was meant to front it was retired in December 2026.
- **Digest** — `src/digest/` is deliberately a *workflow*, not an agent: `facts.ts` computes every number deterministically in code, `generate.ts` makes ONE Opus call with zod-schema-enforced output, `render.ts` does layout in code. It imports the data layer directly, not through MCP — MCP is a process boundary for agents; same-repo code calling functions doesn't need the protocol hop. `facts.ts` is fetch (`gatherWeekFacts`) + pure derive (`deriveWeekFacts`); the manual ingestion path (`src/ingest/`, `fixtures/weekly/`, `docs/ingestion-checklist.md`) feeds hand-transcribed raw inputs into the same derive while the Yahoo API is blocked; `npm run fixture:upload` is the only sanctioned way to put a fixture in the store. Playoff weeks (15–17) add a `playoffs` block from `playoffs.ts`: the title path is derived from results (a game counts only if neither team has already lost a title game), never read off the provider's `bracket` flag alone, and the round name and champion line are layout, not model output.
- **WhatsApp sender** — `src/whatsapp/` is a separate long-lived process (MUFF-62), not a Lambda: WhatsApp has no bot API for consumer groups, so it posts as a linked device on a spare number via Baileys (against WhatsApp ToS; see `docs/whatsapp-sender.md`). The digest never calls it — a delivering run writes one record per week (this is the only delivery since the Telegram league chat was retired in December 2026, so a failed outbox write fails the run) to `outbox/<season>-wNN.json` (`src/digest/outbox.ts`) and the sender drains it: text, then a post-only Game of the Week poll (votes are not read back). Nothing in `src/digest/` may import Baileys; failure alerts go to the admin via Telegram (`TELEGRAM_ADMIN_CHAT_ID`), which is all `src/telegram/bot.ts` does now. Hosting it is IaC and is Anu's.

- **League-history RAG** — `src/rag/` (MUFF-63): past digests from the run archive (one delivered record per week, synthetic weeks excluded) plus `docs/league-rules.md`, chunked by section with `{season, week, team}` metadata, embedded with Bedrock Titan v2 (256-d, normalized), stored as one JSON blob (`rag/index.json`) in the same store, searched by dot product in TypeScript. Exposed as the sixth MCP tool, `search_league_history`. No vector DB, no re-ranking, no framework — `docs/rag-design.md` says why and what it would take to deploy (Bedrock + S3 IAM on the Lambda roles is Anu's IaC).

- **League site** — `src/site/` + `web/` (MUFF-71): a static page (the delivered digest's recap and power rankings, playoff odds with a what-if picker, the playoff bracket those picks produce, luck index, remaining-schedule difficulty) fed by one snapshot, `site/season.json`, which the digest run rewrites non-fatally (`publishSite`; only a delivering run hands it the digest, anything else carries the stored one forward). Standing order everywhere is `rankTeams` in `sim.ts`: record, then points for (Yahoo's standings order). `season.ts` fetches through the provider seam (including `getSchedule`, the one provider function that reads future weeks and is not an MCP tool), `derive.ts` computes, and `sim.ts` is the only arithmetic that runs in the browser — it must stay import-free because it is bundled into `web/app.ts` and unit-tested as the same module. League format constants live in `src/site/config.ts` and mirror `docs/league-rules.md`. Hosting (CloudFront over the private bucket, origin path `/site`) is IaC and is Anu's — `docs/league-site.md`.

- **Free-agent scout** — `src/scout/` (MUFF-72): a private, owner-only tool. `getFreeAgents` (exported from the provider seam but, like `getSchedule`, **not** an MCP tool; Yahoo only, the other providers refuse) returns the available-player pool next to my roster; `derive.ts` is pure arithmetic (gain against my weakest player per position, alert thresholds), `render.ts` does the Telegram text and a self-contained HTML board, `run.ts` dedupes per week via `scout/<season>-wNN.json`. It may write only to that store key, the local `data/scout/board.html`, and `TELEGRAM_ADMIN_CHAT_ID` — never under `site/`, never the league chat. No model call. `docs/scout-design.md`; the scheduled Lambda is not built and its deploy script is Anu's.

- **Season awards** — `src/awards/`: one post a year, built from the run archive (one delivered `WeekFacts` per week), never the provider. `derive.ts` picks every winner in code; the model writes a headline, an intro and one line per award id; `render.ts` prints winners from the facts and gates the prose. `--send` writes `outbox/<season>-awards.json` and an `awards` block on the site snapshot, and refuses to send a post that failed its gate twice. A script, not a schedule. `docs/awards-design.md`.

Cross-cutting invariants:

- **Errors are data.** Tool handlers never throw. Every response is `{status:"ok", data}` or `{status:"error", code, message}`, and error messages tell the agent what to *do* (retry, don't retry, run `npm run auth`). Codes are enumerated in `docs/mcp-tools.md`.
- **Trim at the tool boundary.** Providers return dozens of fields per entity; tools return only what an answer needs. Don't add response fields casually — digest quality and agent cost both ride on token-efficient tool output.
- **Grounding.** The digest model is forbidden to use numbers not present in the facts JSON; the agent prompt requires every stat to come from a tool result. Keep arithmetic in code, prose in the model.
- **Persistence** — `src/store.ts` (`JsonStore`): local files under `data/` in dev, S3 (`HISTORY_BUCKET`) on Lambda. Whole-JSON-blob reads/writes by key, zero-padded weeks so `sort()` is the query engine. ADR-0001 (`docs/adr/`) explains why not DynamoDB. Sleeper player names come from a trimmed map synced daily to S3 by `src/sleeper/sync-lambda.ts`.
- **Auth** — Yahoo OAuth tokens: `.tokens.json` locally, but after first deploy Secrets Manager (`muff/yahoo-tokens`) is the source of truth (Lambda refreshes and writes back; redeploys never overwrite an existing secret). The Agent SDK uses the Claude Code login; the digest's plain Anthropic SDK needs `ANTHROPIC_API_KEY` in `.env`. Sleeper needs no auth.
- **Observability** — every digest run is archived (facts + structured output + rendered text + cost) to the run archive and mirrored as a `MUFF_RUN` line in CloudWatch; archiving is non-fatal by design. `eval/fixtures/` are synthetic weeks pinning edge cases; `eval/golden/` is promoted real runs.

## Docs are the source of truth for design intent

Each subsystem has a design doc recording decisions and their reasoning: `docs/mcp-tools.md`, `docs/agent-design.md`, `docs/digest-design.md`, `docs/deploy.md`, `docs/observability.md`, `docs/whatsapp-sender.md`, `docs/league-site.md`, `docs/awards-design.md`, `docs/scout-design.md`, `docs/sleeper-spike.md`, `docs/ingestion-checklist.md`, `docs/adr/`. When a change alters a documented decision, update the doc in the same change.

## Current plan
The monthly plan lives at `~/Downloads/Fantasy Football & Projects/PLAN-2026-10.md` — read it at the start of every session.
It defines this month's goals and the working rules. In areas it marks **hands-on** (IaC, Python), do not
write the initial implementation — review, explain, and diagnose only, unless Anu
explicitly asks for a fix. Task status lives in Linear (MUFF team); check the
issue before starting.
