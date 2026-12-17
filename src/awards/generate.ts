/**
 * Season awards — the one model call.
 *
 * Same division of labour as the weekly digest (src/digest/generate.ts): the
 * schema fixes the shape, the prompt fixes the grounding, and code has already
 * decided every winner. The model's whole job is a headline, a short intro
 * and one line per award.
 */

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { priceRun, type RunCost } from "../digest/cost.ts";
import { MODEL } from "../digest/generate.ts";
import type { AwardsFacts } from "./derive.ts";

export const AwardsSchema = z.object({
  headline: z.string().describe("One punchy line for the top of the awards post."),
  intro: z.string().describe("2-3 sentences on the season as a whole. If there is a champion, this is where they get their due."),
  citations: z.array(
    z.object({
      id: z.string().describe("The award's id exactly as given in the facts."),
      citation: z.string().describe("One or two sentences: why this team won this award, using its stats."),
    }),
  ),
});

export type AwardsProse = z.infer<typeof AwardsSchema>;

export function awardsPrompt(facts: Pick<AwardsFacts, "league" | "season">): string {
  return `You write the end-of-season awards for the "${facts.league}" fantasy football league group chat, ${facts.season} season. Friends, heavy trash-talk culture, everyone reads it on their phone.

Rules:
- The winners are already decided. Every award in the facts has a winner, the week it happened (if any), a plain description of what it is for (what) and its numbers (stats). Write exactly one citation per award, with the award's id, and never move an award to a different team.
- GROUNDING IS EVERYTHING. A citation may use only the numbers in that award's stats and its week. The intro may use only the champion, the runner-up and numbers that appear in the awards. Never invent a stat, a record, a streak or a storyline that is not in the facts.
- NEVER DO ARITHMETIC. Do not add, subtract or compare stats to make a new number. A correct number you computed yourself is still a violation.
- Write every number as digits, exactly as given: 156.42 is "156.42", never "156" or "about 156".
- Cite numbers, not field names: "left 36.5 on the bench", never "bench_points of 36.5".
- Use team names exactly as given; use the manager's first name when one is given.
- Roast performances, not people. Confident, funny, quotable. The awards for bad weeks are the ones people screenshot; make them sting without being cruel.
- If champion is null, the season's title is not in these facts: do not name or imply a champion, and do not use the words "champion", "champ" or "title" at all, not even to say nobody has been crowned.
- Exactly one citation per award id, each id once.
- The title, emoji, winner and week of each award are printed by the layout. Do not repeat the title, and do not open a citation with the team name.
- SHORT. One or two sentences per citation. No preamble, no sign-off. Fill the schema.`;
}

export interface GeneratedAwards {
  prose: AwardsProse;
  cost: RunCost;
}

export async function generateAwards(facts: AwardsFacts): Promise<GeneratedAwards> {
  const client = new Anthropic();
  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: awardsPrompt(facts),
    messages: [{ role: "user", content: `Season awards facts:\n\n${JSON.stringify(facts, null, 1)}` }],
    output_config: { format: zodOutputFormat(AwardsSchema) },
  });
  if (!response.parsed_output) {
    throw new Error(`Awards generation returned no parseable output (stop_reason: ${response.stop_reason})`);
  }
  return { prose: response.parsed_output, cost: priceRun(response.model ?? MODEL, response.usage) };
}
