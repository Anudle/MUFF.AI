/**
 * Season awards — pure derivation, no I/O.
 *
 * Input is the season as the league actually read it: one archived WeekFacts
 * per week (src/awards/run.ts picks them, same rule as the RAG corpus). Every
 * winner and every number is decided HERE. The model is handed finished
 * awards and writes one line about each; it never picks a winner, and it
 * cannot — the same grounding rule as the weekly digest, applied to a season.
 *
 * Nothing is re-fetched from the provider: an award cites what a digest
 * already told the chat, so "your 36.5 bench points in week 9" is the number
 * people remember arguing about.
 */

import type { WeekFacts } from "../digest/facts.ts";
import { teamKey } from "../digest/team-names.ts";

export interface Award {
  id: string;
  /** Fixed in code, so the list reads the same every year. */
  title: string;
  emoji: string;
  winner: string;
  manager: string | null;
  /** The week it happened, for single-week awards. */
  week: number | null;
  /** What the award is for, in plain words — the model's brief for its one line. */
  what: string;
  /** The numbers the citation may use. Nothing else about the award is citable. */
  stats: Record<string, string | number | boolean>;
}

export interface AwardsFacts {
  league: string;
  season: string;
  /** Weeks the awards were computed from. A gap means an award may have a better claimant nobody archived. */
  weeks: number[];
  champion: string | null;
  runner_up: string | null;
  awards: Award[];
}

const r2 = (n: number) => +n.toFixed(2);

/** Best by `score`; the earliest week wins a dead heat, so the result never depends on input order. */
function best<T extends { week: number }>(items: T[], score: (t: T) => number): T | null {
  return items.reduce<T | null>((top, t) => {
    if (!top) return t;
    const d = score(t) - score(top);
    return d > 0 || (d === 0 && t.week < top.week) ? t : top;
  }, null);
}

export function deriveAwards(input: WeekFacts[]): AwardsFacts | null {
  const weeks = [...input].sort((a, b) => a.week - b.week);
  const last = weeks.at(-1);
  if (!last) return null;

  // Managers change nothing about who won, but the citation reads better with a first name.
  const managerOf = new Map<string, string | null>();
  for (const w of weeks) {
    for (const s of w.standings) managerOf.set(teamKey(s.team), s.manager);
  }
  const manager = (team: string) => managerOf.get(teamKey(team)) ?? null;

  // --- one row per team per game -----------------------------------------------
  const scores = weeks.flatMap((w) =>
    w.results.flatMap((g) => {
      if (g.teams.length !== 2) return [];
      return g.teams.flatMap((t, i) => {
        const opp = g.teams[1 - i];
        if (t.points === null || opp.points === null) return [];
        return [{ week: w.week, team: t.team, points: t.points, opponent: opp.team, opponent_points: opp.points, won: g.winner !== null && teamKey(g.winner) === teamKey(t.team), tied: g.is_tied }];
      });
    }),
  );
  const games = weeks.flatMap((w) =>
    w.results
      .filter((g) => g.margin !== null && !g.is_tied && g.winner !== null)
      .map((g) => ({ week: w.week, winner: g.winner!, loser: g.teams.find((t) => teamKey(t.team) !== teamKey(g.winner!))?.team ?? "?", margin: g.margin! })),
  );

  const awards: Award[] = [];
  const add = (a: Omit<Award, "manager">) => awards.push({ ...a, manager: manager(a.winner) });

  const high = best(scores, (s) => s.points);
  if (high) {
    add({ id: "high_score", title: "Week of the Year", emoji: "🚀", winner: high.team, week: high.week, what: "the highest single-week score of the season", stats: { points: high.points, opponent: high.opponent } });
  }
  const low = best(scores, (s) => -s.points);
  if (low) {
    add({ id: "low_score", title: "The Floor", emoji: "🕳️", winner: low.team, week: low.week, what: "the lowest single-week score of the season", stats: { points: low.points, opponent: low.opponent } });
  }
  const blowout = best(games, (g) => g.margin);
  if (blowout) {
    add({ id: "blowout", title: "Beatdown of the Year", emoji: "🔨", winner: blowout.winner, week: blowout.week, what: "the biggest margin of victory of the season", stats: { margin: blowout.margin, loser: blowout.loser } });
  }
  const nailbiter = best(games, (g) => -g.margin);
  if (nailbiter) {
    add({ id: "nailbiter", title: "Heart Attack Special", emoji: "💓", winner: nailbiter.winner, week: nailbiter.week, what: "the narrowest win of the season", stats: { margin: nailbiter.margin, loser: nailbiter.loser } });
  }
  // The most points anyone scored and still lost; the fewest anyone scored and still won.
  const robbed = best(scores.filter((s) => !s.won && !s.tied), (s) => s.points);
  if (robbed) {
    add({ id: "best_loss", title: "Robbed", emoji: "🧾", winner: robbed.team, week: robbed.week, what: "the most points scored in a loss", stats: { points: robbed.points, opponent: robbed.opponent, opponent_points: robbed.opponent_points } });
  }
  const gifted = best(scores.filter((s) => s.won), (s) => -s.points);
  if (gifted) {
    add({ id: "worst_win", title: "Got Away With It", emoji: "🍀", winner: gifted.team, week: gifted.week, what: "the fewest points scored in a win", stats: { points: gifted.points, opponent: gifted.opponent, opponent_points: gifted.opponent_points } });
  }

  // --- weekly crowns -----------------------------------------------------------
  const crowns = new Map<string, { team: string; count: number; first: number }>();
  for (const w of weeks) {
    if (!w.highest_scorer) continue;
    const k = teamKey(w.highest_scorer.team);
    const row = crowns.get(k) ?? { team: w.highest_scorer.team, count: 0, first: w.week };
    row.count++;
    crowns.set(k, row);
  }
  const crown = [...crowns.values()].sort((a, b) => b.count - a.count || a.first - b.first)[0];
  if (crown && crown.count > 1) {
    add({ id: "weekly_highs", title: "Mr. Tuesday Morning", emoji: "👑", winner: crown.team, week: null, what: "the most weeks as the league's highest scorer", stats: { weeks_as_top_scorer: crown.count } });
  }

  // --- the bench ---------------------------------------------------------------
  const benchWeek = best(
    weeks.flatMap((w) => w.bench_points.map((b) => ({ week: w.week, team: b.team, points: b.bench_points }))),
    (b) => b.points,
  );
  if (benchWeek && benchWeek.points > 0) {
    add({ id: "bench_week", title: "Bench of the Year", emoji: "🪑", winner: benchWeek.team, week: benchWeek.week, what: "the most points left on the bench in a single week", stats: { bench_points: benchWeek.points } });
  }
  const benchTotals = new Map<string, { team: string; total: number; weeks: number }>();
  for (const w of weeks) {
    for (const b of w.bench_points) {
      const row = benchTotals.get(teamKey(b.team)) ?? { team: b.team, total: 0, weeks: 0 };
      row.total += b.bench_points;
      row.weeks++;
      row.team = b.team; // a renamed team keeps its newest name
      benchTotals.set(teamKey(b.team), row);
    }
  }
  const benchSeason = [...benchTotals.values()].sort((a, b) => b.total - a.total)[0];
  if (benchSeason && benchSeason.total > 0) {
    add({ id: "bench_season", title: "Lifetime Achievement in Benching", emoji: "🛋️", winner: benchSeason.team, week: null, what: "the most bench points across the season", stats: { bench_points: r2(benchSeason.total), weeks_counted: benchSeason.weeks } });
  }
  const sit = best(
    weeks.flatMap((w) => (w.worst_start_sit ? [{ week: w.week, ...w.worst_start_sit }] : [])),
    (s) => s.delta,
  );
  if (sit) {
    add({
      id: "start_sit",
      title: "Start/Sit Disaster",
      emoji: "🤦",
      winner: sit.team,
      week: sit.week,
      what: "the worst start/sit decision of the season",
      stats: { benched: sit.benched.name, benched_points: sit.benched.points, started: sit.started.name, started_points: sit.started.points, points_lost: sit.delta, cost_the_game: sit.would_have_flipped_result },
    });
  }

  // --- against projection --------------------------------------------------------
  const over = best(weeks.flatMap((w) => (w.overachiever ? [{ week: w.week, ...w.overachiever }] : [])), (o) => o.delta);
  if (over && over.delta > 0) {
    add({ id: "overachiever", title: "Nobody Saw It Coming", emoji: "📈", winner: over.team, week: over.week, what: "the biggest beat of a weekly projection", stats: { over_projection: over.delta } });
  }
  const under = best(weeks.flatMap((w) => (w.underachiever ? [{ week: w.week, ...w.underachiever }] : [])), (u) => -u.delta);
  if (under && under.delta < 0) {
    add({ id: "underachiever", title: "Projection Fraud", emoji: "📉", winner: under.team, week: under.week, what: "the biggest miss of a weekly projection", stats: { under_projection: Math.abs(under.delta) } });
  }

  // --- season totals, as the last digest published them --------------------------
  const pf = [...last.standings].filter((s) => s.points_for !== null).sort((a, b) => b.points_for! - a.points_for!)[0];
  if (pf) {
    add({ id: "points_for", title: "Points Machine", emoji: "🏭", winner: pf.team, week: null, what: "the most points scored across the season", stats: { points_for: pf.points_for!, record: pf.record } });
  }

  return {
    league: last.league,
    season: last.season,
    weeks: weeks.map((w) => w.week),
    champion: last.playoffs?.champion ?? null,
    runner_up: last.playoffs?.runner_up ?? null,
    awards,
  };
}
