/**
 * MUFF-38/43 — persisted digest state across weekly runs.
 *
 * Power-ranking arrows need what was PUBLISHED last week — regenerating
 * week N-1 on the fly could rank differently and the arrows would lie.
 * So each run persists its rankings; the next run reads them.
 *
 * MUFF-40 kept the Game of the Week poll in the same blob while it was a
 * Telegram poll that the next run closed and counted. The league chat was
 * retired in December 2026; the poll is now post-only in WhatsApp
 * (outbox.ts) and nothing about it is stored here.
 *
 * The local-file-vs-S3 seam moved to store.ts in MUFF-16 (the run archive
 * needed the same one).
 */

import { store } from "../store.ts";

/**
 * Final vote counts, in the poll's option order. What facts.ts turns into
 * percentages — currently fed by nothing, since WhatsApp votes are not read back.
 */
export interface PollTally {
  options: { team: string; votes: number }[];
  closed_at: string;
}

interface History {
  power_rankings: Record<string, { rank: number; team: string }[]>; // "season:week"
  /** Telegram polls posted before the league chat was retired (Dec 2026). No longer read or written. */
  polls?: Record<string, unknown>;
}

const KEY = process.env.HISTORY_KEY ?? "digest-history.json";

export async function loadPowerRankings(
  season: string,
  week: number,
): Promise<{ rank: number; team: string }[] | null> {
  const history = await store.read<History>(KEY);
  return history?.power_rankings[`${season}:${week}`] ?? null;
}

export async function savePowerRankings(
  season: string,
  week: number,
  rankings: { rank: number; team: string }[],
): Promise<void> {
  const history = (await store.read<History>(KEY)) ?? { power_rankings: {} };
  history.power_rankings[`${season}:${week}`] = rankings.map(({ rank, team }) => ({ rank, team }));
  await store.write(KEY, history);
}
