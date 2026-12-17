/**
 * MUFF-71 — write the league site's snapshot to the store. The static page
 * (web/) fetches this one blob; the Tuesday digest run refreshes it, which is
 * what keeps a link shared once in the group from going stale.
 *
 * Non-fatal by the same rule as the run archive and the WhatsApp outbox: the
 * digest is the product, the site is a side output, and a provider hiccup or
 * a missing IAM grant here must never cost the league its Tuesday message.
 */

import { store } from "../store.ts";
import { deriveSeason } from "./derive.ts";
import { gatherSeasonInputs } from "./season.ts";
import type { AwardsFacts } from "../awards/derive.ts";
import type { AwardsProse } from "../awards/generate.ts";
import type { SeasonSnapshot, SiteAwards, SiteDigest } from "./types.ts";

export const SITE_KEY = "site/season.json";

/**
 * The digest already on the site, so a snapshot rebuilt without one (a dry
 * run, `npm run site:snapshot`) keeps the week's recap instead of erasing it.
 * It reads the snapshot's own key rather than the run archive: the digest
 * role can get `site/*` but cannot list `runs/`.
 */
export async function carriedDigest(season: string): Promise<SiteDigest | undefined> {
  try {
    const current = await store.read<SeasonSnapshot>(SITE_KEY);
    return current?.season === season ? current.digest : undefined;
  } catch {
    return undefined;
  }
}

/** Same carry-forward for the season awards: a later digest run must not erase them. */
export async function carriedAwards(season: string): Promise<SiteAwards | undefined> {
  try {
    const current = await store.read<SeasonSnapshot>(SITE_KEY);
    return current?.season === season ? current.awards : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Put the season awards on the site by editing the snapshot in place — the
 * season's numbers are whatever the last digest run left, and awards night is
 * no reason to refetch them. Returns the key, or null if there is no snapshot
 * for that season or the write failed (never throws).
 */
export async function publishAwards(facts: AwardsFacts, prose: AwardsProse): Promise<string | null> {
  try {
    const snapshot = await store.read<SeasonSnapshot>(SITE_KEY);
    if (!snapshot || snapshot.season !== facts.season) {
      console.error(`League site has no ${facts.season} snapshot to add awards to (${SITE_KEY}); run npm run site:snapshot first.`);
      return null;
    }
    const cite = new Map(prose.citations.map((c) => [c.id, c.citation]));
    snapshot.awards = {
      headline: prose.headline,
      intro: prose.intro,
      champion: facts.champion,
      runner_up: facts.runner_up,
      items: facts.awards.map((a) => ({ emoji: a.emoji, title: a.title, winner: a.winner, week: a.week, citation: cite.get(a.id) ?? "" })),
    };
    await store.write(SITE_KEY, snapshot);
    return SITE_KEY;
  } catch (e) {
    console.error(`League site awards failed (${SITE_KEY}): ${(e as Error).message}`);
    return null;
  }
}

/**
 * Returns the key written, or null if anything failed (never throws).
 * Pass `digest` only for a run that is delivering: what the site shows is
 * what the chat saw.
 */
export async function publishSite(digest?: SiteDigest): Promise<string | null> {
  try {
    const snapshot = deriveSeason(await gatherSeasonInputs());
    const shown = digest ?? (await carriedDigest(snapshot.season));
    if (shown) snapshot.digest = shown;
    const awards = await carriedAwards(snapshot.season);
    if (awards) snapshot.awards = awards;
    await store.write(SITE_KEY, snapshot);
    return SITE_KEY;
  } catch (e) {
    console.error(`League site snapshot failed (${SITE_KEY}): ${(e as Error).message}`);
    return null;
  }
}
