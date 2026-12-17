/**
 * Season awards, from the digest run archive.
 *
 *   npm run awards                    → newest season, print to stdout (dry run)
 *   npm run awards -- --season 2026   → a specific season
 *   npm run awards -- --send          → also queue for the WhatsApp sender and put them on the league site
 *
 * Run it the Tuesday after the final, once that week's digest has gone out:
 * the champion comes from the last archived week's playoff facts. Point it at
 * the deployed archive with HISTORY_BUCKET, or pull it first (npm run runs -- --pull).
 */

import { formatCost } from "../src/digest/cost.ts";
import { runAwards } from "../src/awards/run.ts";
import { storeLabel } from "../src/store.ts";

const args = process.argv.slice(2);
const seasonArg = args.indexOf("--season");
const season = seasonArg !== -1 ? args[seasonArg + 1] : undefined;
const send = args.includes("--send");

const result = await runAwards({ season, send });
const { facts, gate, cost } = result.record;
console.log(`\n${result.record.text}\n`);
console.error(`Season ${facts.season}: ${facts.awards.length} awards from ${facts.weeks.length} archived week(s) (${facts.weeks[0]}–${facts.weeks.at(-1)}).`);
if (result.missing_weeks.length) console.error(`Missing weeks: ${result.missing_weeks.join(", ")} — nothing from those weeks could win an award.`);
if (!facts.champion) console.error("No champion in the last archived week: run this after the championship digest.");
console.error(`Gate: ${gate.pass ? "PASS" : `FAIL — ${gate.failed.join("; ")}`}`);
console.error(`Cost: ${formatCost(cost)}`);
console.error(`Archived: ${storeLabel}${result.archived}`);
if (send) {
  console.error(`WhatsApp: queued as ${result.queued} (run \`npm run whatsapp:once\` to post)`);
  console.error(result.site ? `League site: awards written to ${storeLabel}${result.site}` : "League site: NOT updated (see above)");
}
