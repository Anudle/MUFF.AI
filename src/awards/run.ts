/**
 * Season awards — the pipeline: pick the season's weeks from the run archive,
 * derive, generate (gated, one retry), render, archive, and optionally deliver.
 *
 * It is a script, not a schedule: awards go out once a year, the Tuesday
 * after the final, and a human should read them before the league does. Like
 * the digest it is a workflow, not an agent — fixed steps, one model call.
 */

import { listRuns, loadRun, type RunRecord } from "../digest/archive.ts";
import { addCosts, type RunCost } from "../digest/cost.ts";
import { OUTBOX_PREFIX, saveOutbox } from "../digest/outbox.ts";
import { selectCorpusRuns } from "../rag/chunk.ts";
import { publishAwards } from "../site/publish.ts";
import { store } from "../store.ts";
import { deriveAwards, type AwardsFacts } from "./derive.ts";
import { generateAwards, type AwardsProse } from "./generate.ts";
import { checkAwards, renderAwards, type AwardsCheck } from "./render.ts";

const MAX_GENERATIONS = 2;

export const awardsKey = (season: string) => `awards/${season}.json`;
/** Sorts after every weekly record, and the sender drains anything pending under the prefix. */
export const awardsOutboxKey = (season: string) => `${OUTBOX_PREFIX}/${season}-awards.json`;

export interface AwardsRecord {
  season: string;
  generated_at: string;
  facts: AwardsFacts;
  prose: AwardsProse;
  text: string;
  gate: AwardsCheck;
  cost: RunCost;
}

/**
 * One record per week, the one the league read (delivered beats dry run,
 * newest beats older) — the same selection as the RAG corpus, synthetic weeks
 * excluded. Defaults to the newest season in the archive.
 */
export async function loadSeasonWeeks(season?: string): Promise<{ season: string; runs: RunRecord[] } | null> {
  const runs: { key: string; run: RunRecord }[] = [];
  for (const key of await listRuns()) {
    const run = await loadRun(key);
    if (run && run.facts.provenance?.source !== "synthetic") runs.push({ key, run });
  }
  const selected = selectCorpusRuns(runs).map((r) => r.run);
  const target = season ?? selected.map((r) => r.season).sort().at(-1);
  if (!target) return null;
  return { season: target, runs: selected.filter((r) => r.season === target) };
}

export interface AwardsRunResult {
  record: AwardsRecord;
  /** Weeks 1..last with no archived digest; an award may be missing a better claimant from one of these. */
  missing_weeks: number[];
  archived: string;
  queued: string | null;
  site: string | null;
}

export async function runAwards(opts: { season?: string; send: boolean }): Promise<AwardsRunResult> {
  const loaded = await loadSeasonWeeks(opts.season);
  const facts = loaded ? deriveAwards(loaded.runs.map((r) => r.facts)) : null;
  if (!loaded || !facts) {
    throw new Error(`No archived digest runs${opts.season ? ` for season ${opts.season}` : ""} — awards are built from the run archive (npm run runs).`);
  }
  const lastWeek = facts.weeks.at(-1) ?? 0;
  const missing = Array.from({ length: lastWeek }, (_, i) => i + 1).filter((w) => !facts.weeks.includes(w));

  let prose: AwardsProse | undefined;
  let gate: AwardsCheck | undefined;
  let cost: RunCost | undefined;
  for (let attempt = 1; attempt <= MAX_GENERATIONS; attempt++) {
    const generated = await generateAwards(facts);
    prose = generated.prose;
    cost = cost ? addCosts(cost, generated.cost) : generated.cost;
    gate = checkAwards(facts, prose);
    if (gate.pass) break;
    console.error(`Awards gate failed (attempt ${attempt}/${MAX_GENERATIONS}):\n  ${gate.failed.join("\n  ")}`);
  }
  const text = renderAwards(facts, prose!);
  const record: AwardsRecord = { season: facts.season, generated_at: new Date().toISOString(), facts, prose: prose!, text, gate: gate!, cost: cost! };

  const archived = awardsKey(facts.season);
  await store.write(archived, record);

  let queued: string | null = null;
  let site: string | null = null;
  if (opts.send) {
    // Unlike a Tuesday digest nobody is waiting on a clock, so a post that
    // failed its own gate twice is held back rather than shipped.
    if (!record.gate.pass) throw new Error("Awards failed the gate twice; nothing was sent. Re-run, or read the archived record and fix the prompt.");
    queued = awardsOutboxKey(facts.season);
    await saveOutbox(queued, { season: facts.season, week: lastWeek, run_id: `awards-${facts.season}`, text, created_at: record.generated_at, status: "pending" });
    site = await publishAwards(facts, record.prose);
  }
  return { record, missing_weeks: missing, archived, queued, site };
}
