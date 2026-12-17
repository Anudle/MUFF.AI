# Season awards — design decisions

Pipeline: `src/awards/{derive,generate,render,run}.ts` · Runner: `npm run awards`
(dry run) · `-- --send` queues it for WhatsApp and puts it on the league site ·
`-- --season 2026` for a specific season.

One post a year, the Tuesday after the final: a dozen awards, each with a
winner, the week it happened and one line of trash talk. It exists because by
December most of the league is out of the playoffs, and the weekly digest has
become a story about two teams. Awards are about everybody.

## A workflow, like the digest

Same shape as `docs/digest-design.md`, for the same reasons: fixed steps, one
model call, and the split that makes the digest trustworthy.

```
loadSeasonWeeks()          deriveAwards()            generateAwards()        renderAwards()
 run archive, one     →     every winner and    →     ONE Opus call:    →     layout in code
 record per week            number, in CODE           headline, intro,        + checkAwards()
                                                      one line per award
```

**Code picks every winner.** `deriveAwards` is pure: weekly facts in, a list of
`{id, title, emoji, winner, week, what, stats}` out. The model is told the
winners are decided and writes one citation per award id. It cannot move an
award, because the layout prints the title, winner and week from the facts and
only looks up the citation by id. A model that picked winners would be doing
arithmetic over a season, which is the one thing the digest prompt forbids.

**The source is the run archive, not the provider.** Awards are computed from
the `WeekFacts` each delivered digest was written from (one per week, delivered
beats dry run, newest beats older, synthetic weeks excluded — `selectCorpusRuns`,
the RAG corpus's rule). Two reasons: an award then cites the same number the
chat already argued about in week 9, and it costs zero provider calls where
refetching would be 17 scoreboards and 238 rosters. The price is that a week
with no archived digest cannot win anything; the script lists missing weeks.

## The awards

Single-week: highest score, lowest score, biggest margin, narrowest win, most
points in a loss, fewest points in a win, most bench points, worst start/sit,
biggest beat and biggest miss of a projection. Season: most weeks as top
scorer (only if more than one), most bench points in total, most points for
(from the last archived week's standings). Champion and runner-up come from the
last week's `playoffs` facts and are printed by the layout.

A dead heat goes to the earlier week, so the result does not depend on the
order the archive is read in.

Known limits, accepted:

- Teams are matched by `teamKey` of their name. A team that renamed
  mid-season splits its season totals in two.
- Bench awards in playoff weeks only count teams that played (the weekly facts
  already drop the rest).
- "Most points for" is whatever Yahoo's standings said in the last archived
  week; whether that includes playoff weeks is Yahoo's call.

## The gate

`checkAwards` is the weekly rule gate (`src/eval/checks.ts`) cut down to what
can go wrong here: every award has exactly one citation and none is invented;
every number in the prose appears in the awards facts (it reuses
`collectFactNumbers` / `proseNumbers`); and no "champion" in the prose when
the facts have none. One regeneration, same as the digest.

One deliberate difference: **a post that fails the gate twice is not sent.**
The Tuesday digest ships anyway because a late digest is worse than a
slightly-off one. Nobody is waiting on a clock for the awards, and a human
runs the script, so `--send` throws instead.

## Delivery

`--send` does two things, after archiving the record to `awards/<season>.json`:

- writes `outbox/<season>-awards.json` (`status: "pending"`). The WhatsApp
  sender drains every pending record under `outbox/`, so it needs no change.
- `publishAwards` adds an `awards` block to the site snapshot in place — no
  refetch of the season — and `publishSite` carries it forward, the same way
  it carries the week's digest, so a later run cannot erase it.

It is a script, not a Lambda or a schedule: it runs once a year and should be
read before it is sent. Run it against the deployed store
(`HISTORY_BUCKET=… npm run awards`), or pull the archive first
(`npm run runs -- --pull`).
