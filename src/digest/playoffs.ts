/**
 * Playoff facts for the digest — pure, no I/O.
 *
 * The provider only says which side of the bracket a game is on
 * (provider.ts `Bracket`), and that claim is loose: a third-place game can
 * arrive flagged "playoff". So the title path is derived here from results
 * instead of trusted from flags: a game decides the title only if neither
 * team has already lost a title game. That one rule drops third-place and
 * placement games in later rounds without knowing the bracket's shape, and a
 * first-round bye needs no special case (a team that has not played has not
 * lost).
 *
 * Same grounding rule as the rest of facts.ts: the model is never asked to
 * work out who advanced or who is champion — it is told.
 */

import type { getWeekResults } from "../mcp/data.ts";
import { teamKey } from "./team-names.ts";

type WeekResults = Awaited<ReturnType<typeof getWeekResults>>;
type Matchup = WeekResults["matchups"][number];

export type PlayoffRound = "quarterfinal" | "semifinal" | "championship" | "playoff round";

export interface PlayoffFacts {
  /** Named from how many title games were played this week. */
  round: PlayoffRound;
  /** Won a title game this week and plays on. Empty in the championship week. */
  advanced: string[];
  /** Lost a title game this week. */
  eliminated: string[];
  /** Lost a title game in an earlier round. */
  previously_eliminated: string[];
  champion: string | null;
  runner_up: string | null;
  /** Next week's title games, by team name. null after the final or when the provider has no next week. */
  next_round: { round: PlayoffRound; games: string[][] } | null;
}

export const roundName = (games: number): PlayoffRound =>
  games === 1 ? "championship" : games === 2 ? "semifinal" : games === 4 ? "quarterfinal" : "playoff round";

const names = (m: Matchup) => m.teams.map((t) => t.team ?? "?");

/** A week's title games: on the playoff side, and nobody in them has already lost one. */
export function titleGames(week: WeekResults, out: Set<string>): Matchup[] {
  return week.matchups.filter(
    (m) => m.bracket === "playoff" && m.teams.length === 2 && names(m).every((t) => !out.has(teamKey(t))),
  );
}

const loserOf = (m: Matchup) => (m.winner ? (names(m).find((t) => teamKey(t) !== teamKey(m.winner!)) ?? null) : null);

/**
 * `earlier` is every playoff week before this one, oldest first. Returns null
 * for a regular-season week, and the set of title games so facts.ts can tag
 * results and narrow its superlatives without re-deriving them.
 */
export function derivePlayoffs(
  current: WeekResults,
  earlier: WeekResults[],
  upcoming: WeekResults | null,
): { facts: PlayoffFacts; title: Set<Matchup>; out: Set<string> } | null {
  const out = new Set<string>();
  const previously: string[] = [];
  for (const week of earlier) {
    // Losers are collected for the whole week before any is marked out, so
    // two games in the same round never disqualify each other.
    const losers = titleGames(week, out).map(loserOf).filter((t): t is string => t !== null);
    for (const t of losers) out.add(teamKey(t));
    previously.push(...losers);
  }

  const games = titleGames(current, out);
  if (games.length === 0) return null;

  const advanced = games.map((m) => m.winner).filter((t): t is string => t !== null);
  const eliminated = games.map(loserOf).filter((t): t is string => t !== null);
  for (const t of eliminated) out.add(teamKey(t));

  const final = games.length === 1 ? games[0] : null;
  const next = upcoming ? titleGames(upcoming, out) : [];

  return {
    facts: {
      round: roundName(games.length),
      advanced: final ? [] : advanced,
      eliminated,
      previously_eliminated: previously,
      champion: final?.winner ?? null,
      runner_up: final ? loserOf(final) : null,
      next_round: !final && next.length > 0 ? { round: roundName(next.length), games: next.map(names) } : null,
    },
    title: new Set(games),
    out,
  };
}
