/**
 * MUFF-38 — deterministic fact derivation for the weekly digest.
 *
 * The grounding rule that makes the digest better than last season's generic
 * insult bot: EVERY number the model jokes about is computed HERE, in code,
 * from Yahoo data. The model receives finished facts and writes prose around
 * them — it never does arithmetic and never sees raw rosters it could
 * misread. (CCA-F: this is the workflow half of the workflow-vs-agent
 * decision — fixed steps, deterministic code; see docs/digest-design.md.)
 *
 * MUFF-57 split this in two: gatherWeekFacts() FETCHES the four provider
 * payloads, deriveWeekFacts() is the pure derivation over them. The manual
 * ingestion path (fixtures/weekly/, src/ingest/) feeds hand-transcribed
 * provider-shaped inputs into the same derive, so a human never types a
 * margin, a superlative or a delta — those stay computed, same as the API path.
 */

import {
  getLeagueRosters,
  getProvenance,
  getStandings,
  getTransactions,
  getWeekResults,
  resolveLeague,
} from "../mcp/data.ts";
import type { Provenance } from "../mcp/provider.ts";
import { loadPowerRankings, type PollTally } from "./history.ts";
import { derivePlayoffs, roundName, titleGames, type PlayoffFacts, type PlayoffRound } from "./playoffs.ts";
import { teamKey } from "./team-names.ts";

// Slots that score points. Everything else (BN, IR) rides the pine.
const isStarter = (slot: string | null) => slot !== null && slot !== "BN" && slot !== "IR";

/** Can `position` legally fill `slot`? (Yahoo NFL slots.) */
function fits(position: string | null, slot: string | null): boolean {
  if (!position || !slot) return false;
  const positions = position.split(","); // e.g. "RB,WR"
  if (positions.includes(slot)) return true;
  if (slot === "W/R/T") return positions.some((p) => ["WR", "RB", "TE"].includes(p));
  if (slot === "W/R") return positions.some((p) => ["WR", "RB"].includes(p));
  return false;
}

export interface WeekFacts {
  league: string;
  season: string;
  week: number;
  results: {
    winner: string | null;
    is_tied: boolean;
    teams: { team: string; manager: string | null; points: number | null; projected: number | null }[];
    margin: number | null;
    /**
     * Playoff weeks only (absent otherwise): "playoff" decides the title,
     * "consolation" is everything else played that week. Derived in
     * playoffs.ts, not the provider's raw flag.
     */
    bracket?: "playoff" | "consolation";
  }[];
  /**
   * Round, who advanced, who is out, the champion. null in the regular
   * season; absent on records archived before playoff weeks were handled.
   * In a playoff week closest_game and biggest_blowout cover title games
   * only, and bench_points / worst_start_sit only teams that played.
   */
  playoffs?: PlayoffFacts | null;
  highest_scorer: { team: string; points: number } | null;
  lowest_scorer: { team: string; points: number } | null;
  closest_game: { teams: string[]; margin: number } | null;
  biggest_blowout: { winner: string; loser: string; margin: number } | null;
  /** actual − projected, best and worst. */
  overachiever: { team: string; delta: number } | null;
  underachiever: { team: string; delta: number } | null;
  /** Points left on the bench, per team, worst first. */
  bench_points: { team: string; manager: string | null; bench_points: number }[];
  /**
   * Biggest single start/sit blunder league-wide: benched player who
   * outscored a started player he could legally have replaced.
   */
  worst_start_sit: {
    team: string;
    manager: string | null;
    benched: { name: string; points: number };
    started: { name: string; slot: string; points: number };
    delta: number;
    would_have_flipped_result: boolean;
  } | null;
  standings: {
    rank: number | null;
    team: string;
    manager: string | null;
    record: string;
    points_for: number | null;
    streak: string | null;
  }[];
  recent_transactions: { type: string | null; date: string | null; summary: string }[];
  /** The power rankings PUBLISHED in last week's digest (null in week 1 / cold start). */
  previous_power_rankings: { rank: number; team: string }[] | null;
  /**
   * MUFF-40: next week's Game of the Week, picked HERE — the upcoming matchup
   * with the closest projected margin (tiebreak: combined points-for). The
   * model never chooses it. null when the provider has no upcoming week or no
   * projections for it. Once the playoffs start only title games are
   * candidates, and `round` names the round.
   */
  game_of_the_week: {
    week: number;
    round?: PlayoffRound;
    teams: { team: string; manager: string | null; record: string; projected: number }[];
    projected_margin: number;
  } | null;
  /**
   * MUFF-40: how the chat voted on THIS week's Game of the Week, closed
   * before this run. Percentages are computed here, never by the model.
   * null when there was no poll, or nobody voted.
   */
  group_predictions: {
    teams: { team: string; votes: number; pct: number }[];
    total_votes: number;
    winner: string | null;
    /** The side most votes backed (null on an even split). */
    majority_backed: string | null;
    majority_right: boolean | null;
  } | null;
  /**
   * MUFF-58: where these numbers came from (API vs. hand-transcribed).
   * Archived with the run and logged; stripped before the model sees the
   * facts (generate.ts) and ignored by the groundedness checker.
   */
  provenance: Provenance;
}

/** The four provider payloads (plus last week's published rankings) that every fact derives from. */
export interface WeekInputs {
  results: Awaited<ReturnType<typeof getWeekResults>>;
  standings: Awaited<ReturnType<typeof getStandings>>;
  transactions: Awaited<ReturnType<typeof getTransactions>>;
  rosters: Awaited<ReturnType<typeof getLeagueRosters>>;
  previous_power_rankings: WeekFacts["previous_power_rankings"];
  provenance: Provenance;
  /** MUFF-40: the scoreboard for week+1 (projections only, pre-kickoff). Optional — the manual path has none. */
  upcoming?: Awaited<ReturnType<typeof getWeekResults>> | null;
  /** MUFF-40: the closed poll for THIS week, if one was posted and closed. */
  poll?: PollTally | null;
  /** Every playoff week before this one, oldest first. Empty or absent in the regular season and round one. */
  earlier_playoff_weeks?: Awaited<ReturnType<typeof getWeekResults>>[];
}

export async function gatherWeekFacts(week?: number): Promise<WeekFacts> {
  const league = await resolveLeague();
  // For the Tuesday digest with no explicit week, recap the LAST completed
  // week: during the season Yahoo's current_week has already advanced by
  // Tuesday morning.
  let w =
    week ??
    (league.is_finished ? league.current_week : Math.max(league.start_week, league.current_week - 1));

  let results = await getWeekResults(w);
  // The Tuesday after the final: current_week cannot advance past end_week,
  // so until Yahoo flips is_finished the rule above would recap the
  // semifinals again. If the last week is fully played, that is the week.
  if (week === undefined && !league.is_finished && league.current_week === league.end_week && w < league.end_week) {
    const last = await getWeekResults(league.end_week);
    if (last.matchups.length > 0 && last.matchups.every((m) => m.status === "postevent")) {
      w = league.end_week;
      results = last;
    }
  }
  // Who is still alive depends on every earlier round, so a playoff week
  // walks back until it reaches the regular season (two extra fetches at most).
  const earlier: (typeof results)[] = [];
  if (results.matchups.some((m) => m.bracket === "playoff")) {
    for (let x = w - 1; x >= league.start_week; x--) {
      const prior = await getWeekResults(x);
      if (!prior.matchups.some((m) => m.bracket === "playoff")) break;
      earlier.unshift(prior);
    }
  }
  return deriveWeekFacts(w, {
    earlier_playoff_weeks: earlier,
    results,
    standings: await getStandings(),
    transactions: await getTransactions(15),
    rosters: await getLeagueRosters(w),
    previous_power_rankings: await loadPowerRankings(results.season, w - 1),
    provenance: await getProvenance(w),
    // Off-season, final week, or a provider that refuses future weeks
    // (fixture mode): no upcoming scoreboard means no poll, not a failed digest.
    upcoming: await getWeekResults(w + 1).catch(() => null),
    // No vote source: the Telegram league chat that hosted the poll is retired
    // and WhatsApp votes cannot be read back (docs/whatsapp-sender.md).
    poll: null,
  });
}

/** MUFF-40: closest projected margin wins; combined points-for breaks a tie (the bigger game). */
function pickGameOfTheWeek(
  upcoming: WeekInputs["upcoming"],
  standings: WeekFacts["standings"],
  /** Teams already out of the title race (team keys). */
  out: Set<string>,
): WeekFacts["game_of_the_week"] {
  if (!upcoming) return null;
  const byTeam = new Map(standings.map((s) => [teamKey(s.team), s]));
  // Once the upcoming week is a playoff week, only a game that decides the
  // title is worth a poll — never a consolation or placement game.
  const title = titleGames(upcoming, out);
  const pool = title.length > 0 ? title : upcoming.matchups;
  const candidates = pool
    .filter(
      (m) =>
        m.teams.length === 2 &&
        m.teams.every((t) => t.team && t.projected_points !== null) &&
        // A week that already has points on the board is not upcoming.
        m.teams.every((t) => !t.points),
    )
    .map((m) => ({
      teams: m.teams,
      margin: +Math.abs(m.teams[0].projected_points! - m.teams[1].projected_points!).toFixed(2),
      points_for: m.teams.reduce((sum, t) => sum + (byTeam.get(teamKey(t.team!))?.points_for ?? 0), 0),
    }))
    .sort((a, b) => a.margin - b.margin || b.points_for - a.points_for);
  const pick = candidates[0];
  if (!pick) return null;
  return {
    week: upcoming.week,
    ...(title.length > 0 ? { round: roundName(title.length) } : {}),
    teams: pick.teams.map((t) => ({
      team: t.team!,
      manager: t.manager,
      record: byTeam.get(teamKey(t.team!))?.record ?? "0-0",
      projected: t.projected_points!,
    })),
    projected_margin: pick.margin,
  };
}

/** MUFF-40: the closed poll against what actually happened. Nobody voted → null, no receipts. */
function deriveGroupPredictions(
  poll: WeekInputs["poll"],
  games: WeekFacts["results"],
): WeekFacts["group_predictions"] {
  if (!poll) return null;
  const total = poll.options.reduce((sum, o) => sum + o.votes, 0);
  if (total === 0) return null;
  const teams = poll.options.map((o) => ({ team: o.team, votes: o.votes, pct: Math.round((o.votes / total) * 100) }));
  const game = games.find((g) => poll.options.every((o) => g.teams.some((t) => teamKey(t.team) === teamKey(o.team))));
  const winner = game?.winner ?? null;
  const [top, second] = [...teams].sort((a, b) => b.votes - a.votes);
  const majority = top && second && top.votes > second.votes ? top.team : null;
  return {
    teams,
    total_votes: total,
    winner,
    majority_backed: majority,
    majority_right: majority && winner ? teamKey(majority) === teamKey(winner) : null,
  };
}

/**
 * Pure derivation: no I/O, no provider, deterministic for a given input.
 * Everything the digest model is allowed to cite is computed here.
 */
export function deriveWeekFacts(w: number, inputs: WeekInputs): WeekFacts {
  const { results, standings, transactions } = inputs;
  const playoffs = derivePlayoffs(results, inputs.earlier_playoff_weeks ?? [], inputs.upcoming ?? null);
  // --- matchup-level facts ---------------------------------------------------
  const games = results.matchups.map((m) => {
    const pts = m.teams.map((t) => t.points).filter((p): p is number => p !== null);
    // 2-decimal rounding: raw subtraction yields 3.3799999999999955, which the
    // model would faithfully quote (MUFF-57 found this via the manual path).
    const margin = pts.length === 2 ? +Math.abs(pts[0] - pts[1]).toFixed(2) : null;
    return {
      winner: m.winner,
      is_tied: m.is_tied,
      teams: m.teams.map((t) => ({
        team: t.team ?? "?",
        manager: t.manager,
        points: t.points,
        projected: t.projected_points,
      })),
      margin,
      ...(playoffs ? { bracket: playoffs.title.has(m) ? ("playoff" as const) : ("consolation" as const) } : {}),
    };
  });

  const scored = games.flatMap((g) => g.teams).filter((t) => t.points !== null);
  const byPoints = [...scored].sort((a, b) => b.points! - a.points!);
  // In a playoff week the closest game and the blowout are about the title.
  const decided = games.filter((g) => g.margin !== null && !g.is_tied && (!playoffs || g.bracket === "playoff"));
  // A superlative needs something to be compared with: the final is the only
  // title game of its week, and "closest game and biggest blowout" of one is noise.
  const comparable = !playoffs || decided.length > 1;
  const closest = comparable ? ([...decided].sort((a, b) => a.margin! - b.margin!)[0] ?? null) : null;
  const blowout = comparable ? ([...decided].sort((a, b) => b.margin! - a.margin!)[0] ?? null) : null;

  const deltas = scored
    .filter((t) => t.projected !== null)
    .map((t) => ({ team: t.team, delta: +(t.points! - t.projected!).toFixed(2) }))
    .sort((a, b) => b.delta - a.delta);

  // --- roster-level facts (bench points, start/sit) --------------------------
  // A team with no game in a playoff week has a locked roster and nothing to
  // be roasted for; the regular season is left exactly as it was.
  const playing = new Set(games.flatMap((g) => g.teams.map((t) => teamKey(t.team))));
  const rosters = playoffs
    ? { ...inputs.rosters, teams: inputs.rosters.teams.filter((t) => playing.has(teamKey(t.team))) }
    : inputs.rosters;
  const bench = rosters.teams
    .map((t) => ({
      team: t.team,
      manager: t.manager,
      bench_points: +t.players
        .filter((p) => p.slot === "BN")
        .reduce((sum, p) => sum + (p.points ?? 0), 0)
        .toFixed(2),
    }))
    .sort((a, b) => b.bench_points - a.bench_points);

  let worstStartSit: WeekFacts["worst_start_sit"] = null;
  for (const t of rosters.teams) {
    const starters = t.players.filter((p) => isStarter(p.slot));
    for (const b of t.players.filter((p) => p.slot === "BN" && p.points !== null)) {
      for (const s of starters) {
        if (s.points === null || !fits(b.position, s.slot)) continue;
        const delta = +(b.points! - s.points).toFixed(2);
        if (delta <= (worstStartSit?.delta ?? 0)) continue;
        const game = games.find((g) => g.teams.some((gt) => gt.team === t.team));
        const me = game?.teams.find((gt) => gt.team === t.team);
        const opp = game?.teams.find((gt) => gt.team !== t.team);
        const lost = !!game && game.winner !== null && game.winner !== t.team;
        const flips =
          lost && me?.points != null && opp?.points != null && me.points + delta > opp.points;
        worstStartSit = {
          team: t.team,
          manager: t.manager,
          benched: { name: b.name ?? "?", points: b.points! },
          started: { name: s.name ?? "?", slot: s.slot ?? "?", points: s.points },
          delta,
          would_have_flipped_result: flips,
        };
      }
    }
  }

  const standingsRows = standings.standings.map((s) => ({
    rank: s.rank,
    team: s.team ?? "?",
    manager: s.manager,
    record: `${s.wins ?? 0}-${s.losses ?? 0}${s.ties ? `-${s.ties}` : ""}`,
    points_for: s.points_for,
    streak: s.streak,
  }));

  return {
    league: results.league,
    season: results.season,
    week: w,
    results: games,
    playoffs: playoffs?.facts ?? null,
    highest_scorer: byPoints[0] ? { team: byPoints[0].team, points: byPoints[0].points! } : null,
    lowest_scorer: byPoints.at(-1)
      ? { team: byPoints.at(-1)!.team, points: byPoints.at(-1)!.points! }
      : null,
    closest_game: closest
      ? { teams: closest.teams.map((t) => t.team), margin: closest.margin! }
      : null,
    biggest_blowout:
      blowout && blowout.winner
        ? {
            winner: blowout.winner,
            loser: blowout.teams.find((t) => t.team !== blowout.winner)?.team ?? "?",
            margin: blowout.margin!,
          }
        : null,
    overachiever: deltas[0] ?? null,
    underachiever: deltas.at(-1) ?? null,
    bench_points: bench,
    worst_start_sit: worstStartSit,
    standings: standingsRows,
    previous_power_rankings: inputs.previous_power_rankings,
    game_of_the_week: pickGameOfTheWeek(inputs.upcoming ?? null, standingsRows, playoffs?.out ?? new Set()),
    group_predictions: deriveGroupPredictions(inputs.poll ?? null, games),
    provenance: inputs.provenance,
    recent_transactions: transactions.transactions.slice(0, 10).map((t) => ({
      type: t.type,
      date: t.date,
      summary: t.players
        .map((p) => `${p.name} (${p.position}) ${p.action}: ${p.from ?? "?"} → ${p.to ?? "?"}`)
        .join("; "),
    })),
  };
}
