/**
 * Season awards. Pins that code picks every winner from archived weekly
 * facts (ties go to the earlier week), that the layout prints winners from
 * the facts rather than the model, and that the gate catches the three ways
 * the prose can go wrong: a missing award, an invented number, an uncrowned
 * champion.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test } from "node:test";
import { deriveAwards } from "../src/awards/derive.ts";
import { checkAwards, renderAwards } from "../src/awards/render.ts";
import type { WeekFacts } from "../src/digest/facts.ts";

const load = (name: string) => JSON.parse(fs.readFileSync(`eval/fixtures/${name}.json`, "utf8")) as WeekFacts;
// Three synthetic weeks from the same eight-team league, made one season.
const season = [load("2025-w09-quiet-week"), load("2025-w17-playoff-championship"), load("2025-w16-playoff-semifinal")];
const facts = deriveAwards(season)!;
const award = (id: string) => facts.awards.find((a) => a.id === id)!;

test("no weeks, no awards", () => {
  assert.equal(deriveAwards([]), null);
});

test("weeks are ordered and the champion comes from the last one", () => {
  assert.deepEqual(facts.weeks, [9, 16, 17]);
  assert.equal(facts.champion, "Cow Bellz");
  assert.equal(facts.runner_up, "This One's for John");
  assert.equal(deriveAwards(season.slice(0, 1))!.champion, null);
});

test("single-week awards name the team, the week and the number", () => {
  // 141.06 in the week-16 consolation game is the best score in these three weeks.
  assert.deepEqual([award("high_score").winner, award("high_score").week, award("high_score").stats.points], ["CharBenét Ramsey", 16, 141.06]);
  assert.deepEqual([award("low_score").winner, award("low_score").week, award("low_score").stats.points], ["JustBoxes", 16, 71.5]);
  assert.deepEqual([award("blowout").winner, award("blowout").stats.loser, award("blowout").stats.margin], ["CharBenét Ramsey", "JustBoxes", 69.56]);
  assert.equal(award("nailbiter").stats.margin, 0.76);
  assert.equal(award("start_sit").stats.cost_the_game, true);
});

test("robbed and got-away-with-it read the result, not just the score", () => {
  const robbed = award("best_loss");
  assert.ok((robbed.stats.points as number) < (robbed.stats.opponent_points as number));
  const gifted = award("worst_win");
  assert.ok((gifted.stats.points as number) > (gifted.stats.opponent_points as number));
  // Nobody lost with more than the runner-up's 109.86 in the final.
  assert.deepEqual([robbed.winner, robbed.week, robbed.stats.points], ["This One's for John", 17, 109.86]);
});

test("season totals add up across weeks", () => {
  const bench = award("bench_season");
  const total = season.reduce((n, w) => n + (w.bench_points.find((b) => b.team === bench.winner)?.bench_points ?? 0), 0);
  assert.equal(bench.stats.bench_points, +total.toFixed(2));
  assert.equal(bench.stats.weeks_counted, 3);
  assert.equal(award("points_for").stats.points_for, 1688.42);
});

test("a tie goes to the earlier week, whatever order the weeks arrive in", () => {
  const twin = { ...season[0], week: 3 };
  const a = deriveAwards([season[0], twin])!.awards.find((x) => x.id === "high_score")!;
  const b = deriveAwards([twin, season[0]])!.awards.find((x) => x.id === "high_score")!;
  assert.equal(a.week, 3);
  assert.equal(b.week, 3);
});

const prose = {
  headline: "Cow Bellz are your champions",
  intro: "A season of bench crimes.",
  citations: facts.awards.map((a) => ({ id: a.id, citation: `Earned in full${a.week !== null ? ` in week ${a.week}` : ""}.` })),
};

test("layout prints winners from the facts, in the facts' order", () => {
  const text = renderAwards(facts, { ...prose, citations: [...prose.citations].reverse() });
  assert.match(text, /🏆 \*Champion: Cow Bellz\* — runner-up This One's for John/);
  assert.match(text, /🚀 \*Week of the Year\* — CharBenét Ramsey \(week 16\)/);
  assert.ok(text.indexOf("Week of the Year") < text.indexOf("Points Machine"));
});

test("the gate passes grounded prose and names what is wrong otherwise", () => {
  assert.deepEqual(checkAwards(facts, prose), { pass: true, failed: [] });

  const dropped = checkAwards(facts, { ...prose, citations: prose.citations.slice(1) });
  assert.match(dropped.failed.join(), /no citation for: high_score/);

  const invented = checkAwards(facts, { ...prose, intro: "They averaged 999.9 a week." });
  assert.match(invented.failed.join(), /intro: "999.9"/);

  const uncrowned = deriveAwards(season.slice(0, 1))!;
  const early = checkAwards(uncrowned, { ...prose, citations: uncrowned.awards.map((a) => ({ id: a.id, citation: "Deserved." })) });
  assert.match(early.failed.join(), /no champion in facts/);
});
