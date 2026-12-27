/**
 * MUFF-43 — the digest pipeline as one reusable function.
 *
 * gather → generate → render → persist rankings → archive → publish to the league site.
 * Callers: scripts/digest.ts (CLI, dry-run by default) and
 * src/digest/lambda.ts (EventBridge Scheduler, sends by default).
 *
 * MUFF-16 added the archive step and the cost on the result. Ordering matters:
 * delivery happens LAST, after everything that could throw. A run that sends
 * the digest and then dies has already done its job; a run that archives and
 * then dies has sent nothing, and the league notices that.
 */

import { archiveRun, type GateResult } from "./archive.ts";
import { addCosts, type RunCost } from "./cost.ts";
import { evaluateRecord } from "../eval/checks.ts";
import type { Provenance } from "../mcp/provider.ts";
import { gatherWeekFacts } from "./facts.ts";
import { generateDigest } from "./generate.ts";
import { savePowerRankings } from "./history.ts";
import { renderDigest } from "./render.ts";
import { toSiteDigest } from "../site/derive.ts";
import { publishSite } from "../site/publish.ts";

/**
 * Progress lines. Locally they go to stderr so stdout stays the digest text
 * (scripts/digest.ts prints it there); on Lambda, console.error would tag
 * every line ERROR in CloudWatch and drown the one signal that matters — a
 * failed invocation — so they log at INFO instead.
 */
const progress = process.env.AWS_LAMBDA_FUNCTION_NAME ? console.info : console.error;

/** How many times the model may be asked for a week before we ship what we have. */
const MAX_GENERATIONS = 2;

export interface DigestRunResult {
  run_id: string;
  season: string;
  week: number;
  text: string;
  /** Inline rule-gate verdict: did the shipped digest pass, and how many generations it took. */
  gate: GateResult;
  cost: RunCost;
  duration_ms: number;
  /** Archive key, or null if the archive write failed (non-fatal). */
  archived: string | null;
  /** Where the week's numbers came from (MUFF-58) — surfaced for the log line. */
  provenance: Provenance;
  /** MUFF-71: league-site snapshot key, or null if a dry run could not rebuild it. A sending run throws instead. */
  site_published: string | null;
}

export async function runDigest(opts: {
  week?: number;
  send: boolean;
}): Promise<DigestRunResult> {
  const runId = crypto.randomUUID();
  const startedAt = new Date();

  progress(`Gathering facts${opts.week ? ` for week ${opts.week}` : ""}…`);
  const facts = await gatherWeekFacts(opts.week);
  progress(
    `Week ${facts.week}: ${facts.results.length} matchups, ` +
      `${facts.bench_points.length} rosters, ` +
      `worst start/sit: ${facts.worst_start_sit ? `${facts.worst_start_sit.team} (${facts.worst_start_sit.delta} pts)` : "none"}`,
  );

  // The rule gate (src/eval/checks.ts) runs inline, not just in CI: a digest
  // that fails it is regenerated once (MUFF-60 punch list #1). Second attempt
  // ships regardless — a slightly-off digest beats a missed Tuesday, and the
  // archive records both verdicts so the eval can see what happened.
  let digest, cost, text;
  const attempts: GateResult["attempts"] = [];
  for (let attempt = 1; ; attempt++) {
    progress(attempt === 1 ? "Generating digest…" : `Gate failed — regenerating (attempt ${attempt}/${MAX_GENERATIONS})…`);
    const generated = await generateDigest(facts);
    const t = renderDigest(facts, generated.digest);
    const report = evaluateRecord({ facts, digest: generated.digest, text: t });
    attempts.push({ pass: report.pass, failed: report.checks.filter((c) => !c.ok).map((c) => `${c.id}: ${c.detail}`) });
    cost = cost ? addCosts(cost, generated.cost) : generated.cost;
    digest = generated.digest;
    text = t;
    if (report.pass || attempt >= MAX_GENERATIONS) break;
    progress(`  ${attempts[attempts.length - 1].failed.join("\n  ")}`);
  }
  const gate: GateResult = { pass: attempts[attempts.length - 1].pass, attempts };

  // Persist this week's rankings so next week's digest can show movement.
  // (Re-running a week overwrites its entry — latest run is what "published" means.)
  await savePowerRankings(facts.season, facts.week, digest.power_rankings);

  const finishedAt = new Date();
  const durationMs = finishedAt.getTime() - startedAt.getTime();

  // Archive BEFORE sending: the record says whether delivery was attempted,
  // and a dry run is just as much evidence as a delivered one.
  const archived = await archiveRun({
    run_id: runId,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: durationMs,
    season: facts.season,
    week: facts.week,
    delivery_attempted: opts.send,
    cost,
    facts,
    digest,
    text,
    gate,
  });

  // MUFF-71: refresh the league site's season snapshot. Like the archive it
  // runs on dry runs too and never throws itself (see below for a sending run), and it
  // is whole-season, so it is the same snapshot whichever week this run was for.
  // Only a delivering run hands over its digest: the site shows
  // only published digests, and a dry run keeps whatever recap is already there.
  const sitePublished = await publishSite(
    opts.send ? toSiteDigest(facts.week, digest, facts.previous_power_rankings) : undefined,
  );
  if (sitePublished) progress(`League site snapshot written: ${sitePublished}.`);

  // The site is the only place the league reads the digest, so on a sending
  // run a failed publish is a failed run: the Lambda reports an error and the
  // scheduler retries, instead of a week that silently never appeared.
  if (opts.send && !sitePublished) {
    throw new Error("Digest was generated and archived but the league site could not be updated (see the error above).");
  }

  return {
    run_id: runId,
    season: facts.season,
    week: facts.week,
    text,
    gate,
    cost,
    duration_ms: durationMs,
    archived,
    provenance: facts.provenance,
    site_published: sitePublished,
  };
}
