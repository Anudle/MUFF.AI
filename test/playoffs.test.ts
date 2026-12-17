/**
 * Playoff weeks in the digest. Pins the one rule the title path is derived
 * from (a game counts only if neither team has already lost a title game),
 * what that does to the week's facts, and the two eval checks that keep the
 * model's rankings and its "champion" honest.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { deriveWeekFacts, type WeekInputs } from "../src/digest/facts.ts";
import { renderDigest } from "../src/digest/render.ts";
import { evaluateRecord } from "../src/eval/checks.ts";
import { buildGroundedDigest } from "../src/eval/synthetic.ts";

type Week = WeekInputs["results"];
type Bracket = Week["matchups"][number]["bracket"];

const TEAMS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];

/** A played game; the first team listed is the winner unless `played` is false. */
function game(a: string, b: string, bracket: Bracket, pa = 100, pb = 80, played = true) {
  return {
    status: played ? "postevent" : "preevent",
    bracket,
    is_tied: false,
    winner: played ? a : null,
    teams: [
      { team: a, manager: null, points: played ? pa : null, projected_points: pa },
      { team: b, manager: null, points: played ? pb : null, projected_points: pb },
    ],
  };
}
const week = (n: number, matchups: Week["matchups"]): Week => ({ league: "Test", season: "2026", week: n, matchups });

// Eight of ten make it. I and J never touch the title bracket.
const quarters = week(15, [
  game("A", "H", "playoff", 120, 70),
  game("B", "G", "playoff", 101, 100),
  game("C", "F", "playoff"),
  game("D", "E", "playoff"),
  game("I", "J", "consolation", 150, 60),
]);
// Semifinals, plus placement games the provider still flags "playoff".
const semis = week(16, [
  game("A", "D", "playoff", 110, 90),
  game("B", "C", "playoff", 95, 94),
  game("E", "H", "playoff", 140, 50),
  game("F", "G", "consolation"),
]);
const final = week(17, [
  game("A", "B", "playoff", 130, 125),
  game("C", "D", "playoff", 160, 60), // third place
  game("E", "F", "consolation"),
]);
const unplayed = (w: Week): Week => ({
  ...w,
  matchups: w.matchups.map((m) => game(m.teams[0].team!, m.teams[1].team!, m.bracket, m.teams[0].points!, m.teams[1].points!, false)),
});

function inputs(results: Week, earlier: Week[], upcoming: Week | null): WeekInputs {
  return {
    results,
    earlier_playoff_weeks: earlier,
    upcoming,
    standings: {
      league: "Test",
      season: "2026",
      standings: TEAMS.map((team, i) => ({
        rank: i + 1,
        team,
        manager: null,
        is_my_team: false,
        wins: 10 - i,
        losses: 4 + i,
        ties: 0,
        points_for: 1500 - i * 10,
        points_against: 1400,
        streak: "W1",
      })),
    },
    transactions: { league: "Test", season: "2026", transactions: [] },
    rosters: {
      league: "Test",
      season: "2026",
      week: results.week,
      teams: TEAMS.map((team, i) => ({
        team,
        manager: null,
        players: [{ name: `${team} bench`, position: "WR", slot: "BN", nfl_team: null, status: null, bye_week: null, points: 30 - i }],
      })),
    },
    previous_power_rankings: null,
    provenance: { source: "synthetic", ingested_by: null, ingested_at: null },
  };
}

test("a regular-season week has no playoff facts and untagged results", () => {
  const regular = week(14, [game("A", "B", null), game("C", "D", null)]);
  const facts = deriveWeekFacts(14, inputs(regular, [], null));
  assert.equal(facts.playoffs, null);
  assert.ok(facts.results.every((r) => !("bracket" in r)));
});

test("quarterfinals: winners advance, losers are out, next round is named", () => {
  const facts = deriveWeekFacts(15, inputs(quarters, [], unplayed(semis)));
  assert.deepEqual(facts.playoffs, {
    round: "quarterfinal",
    advanced: ["A", "B", "C", "D"],
    eliminated: ["H", "G", "F", "E"],
    previously_eliminated: [],
    champion: null,
    runner_up: null,
    // E–H is flagged "playoff" by the provider but both already lost.
    next_round: { round: "semifinal", games: [["A", "D"], ["B", "C"]] },
  });
  assert.deepEqual(
    facts.results.map((r) => r.bracket),
    ["playoff", "playoff", "playoff", "playoff", "consolation"],
  );
});

test("superlatives and roasts stay on the title path in a playoff week", () => {
  const facts = deriveWeekFacts(15, inputs({ ...quarters, matchups: quarters.matchups.slice(0, 4) }, [], null));
  // I and J have no game this week: locked rosters, no bench roast.
  assert.deepEqual(facts.bench_points.map((b) => b.team), ["A", "B", "C", "D", "E", "F", "G", "H"]);

  const withConsolation = deriveWeekFacts(15, inputs(quarters, [], null));
  // I beat J by 90 in the consolation game; the blowout that counts is A over H by 50.
  assert.deepEqual(withConsolation.biggest_blowout, { winner: "A", loser: "H", margin: 50 });
  assert.deepEqual(withConsolation.closest_game, { teams: ["B", "G"], margin: 1 });
});

test("semifinals: placement games are consolation, and only the final can be Game of the Week", () => {
  const facts = deriveWeekFacts(16, inputs(semis, [quarters], unplayed(final)));
  assert.equal(facts.playoffs?.round, "semifinal");
  assert.deepEqual(facts.playoffs?.advanced, ["A", "B"]);
  assert.deepEqual(facts.playoffs?.eliminated, ["D", "C"]);
  assert.deepEqual(facts.playoffs?.previously_eliminated, ["H", "G", "F", "E"]);
  assert.deepEqual(facts.results.map((r) => r.bracket), ["playoff", "playoff", "consolation", "consolation"]);
  assert.deepEqual(facts.playoffs?.next_round, { round: "championship", games: [["A", "B"]] });
  // C–D is projected 160–60 and A–B 130–125, but even a closer third-place game could not be picked.
  assert.equal(facts.game_of_the_week?.round, "championship");
  assert.deepEqual(facts.game_of_the_week?.teams.map((t) => t.team), ["A", "B"]);
});

test("the week before the playoffs picks its Game of the Week from the title bracket", () => {
  const regular = week(14, [game("A", "B", null), game("I", "J", null)]);
  // I–J is projected dead level, the closest game on the slate — and not a title game.
  const next = unplayed({ ...quarters, matchups: [...quarters.matchups.slice(0, 4), game("I", "J", "consolation", 100, 100)] });
  const facts = deriveWeekFacts(14, inputs(regular, [], next));
  assert.equal(facts.playoffs, null);
  assert.equal(facts.game_of_the_week?.round, "quarterfinal");
  assert.deepEqual(facts.game_of_the_week?.teams.map((t) => t.team), ["B", "G"]);
});

test("the final crowns a champion in the facts and in the layout", () => {
  const facts = deriveWeekFacts(17, inputs(final, [quarters, semis], null));
  assert.equal(facts.playoffs?.round, "championship");
  assert.equal(facts.playoffs?.champion, "A");
  assert.equal(facts.playoffs?.runner_up, "B");
  assert.deepEqual(facts.playoffs?.advanced, []);
  assert.equal(facts.playoffs?.next_round, null);
  assert.equal(facts.game_of_the_week, null);
  // One title game: nothing to be the closest or the biggest of.
  assert.equal(facts.closest_game, null);
  assert.equal(facts.biggest_blowout, null);
  assert.equal(facts.results[0].margin, 5);

  const text = renderDigest(facts, buildGroundedDigest(facts));
  assert.match(text, /Week 17 · Championship/);
  assert.match(text, /🏆 \*Champion: A\* — runner-up B/);
});

test("an unfinished final has no champion yet", () => {
  const facts = deriveWeekFacts(17, inputs(unplayed(final), [quarters, semis], null));
  assert.equal(facts.playoffs?.round, "championship");
  assert.equal(facts.playoffs?.champion, null);
  assert.equal(facts.playoffs?.runner_up, null);
});

test("playoff_order: a team out of the bracket may not outrank one still in it", () => {
  const facts = deriveWeekFacts(16, inputs(semis, [quarters], unplayed(final)));
  const good = buildGroundedDigest(facts);
  const report = (digest: typeof good) => evaluateRecord({ facts, digest, text: renderDigest(facts, digest) });
  assert.ok(report(good).pass, JSON.stringify(report(good).checks.filter((c) => !c.ok)));

  // Swap B (still alive) with whoever sits third: an eliminated team now outranks it.
  const swapped = {
    ...good,
    power_rankings: good.power_rankings.map((p) =>
      p.team === "B" ? { ...p, rank: 3 } : p.rank === 3 ? { ...p, rank: 2 } : p,
    ),
  };
  const failed = report(swapped).checks.find((c) => c.id === "playoff_order");
  assert.equal(failed?.ok, false);
});

test("champion_grounded: nobody is crowned before the facts name a champion", () => {
  const facts = deriveWeekFacts(16, inputs(semis, [quarters], unplayed(final)));
  const good = buildGroundedDigest(facts);
  const early = { ...good, headline: "A is your champion" };
  const check = (d: typeof good) =>
    evaluateRecord({ facts, digest: d, text: renderDigest(facts, d) }).checks.find((c) => c.id === "champion_grounded");
  assert.equal(check(good)?.ok, true);
  assert.equal(check(early)?.ok, false);
  // "championship" is the round's name, not a coronation.
  assert.equal(check({ ...good, headline: "A and B reach the championship" })?.ok, true);
});
