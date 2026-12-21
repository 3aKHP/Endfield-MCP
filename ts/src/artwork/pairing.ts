/**
 * Cross-snapshot pairing verification between `efdp-artwork/v1` manifests and
 * bound `efdp-reading/v1` SQLite databases (`docs/admin/artwork-workflow.md` §3.1).
 *
 * Works identically in both multi-generation store mode and single-database
 * `EF_STORY_DB` mode because `provenance.indexes` is a required table of
 * `efdp-reading/v1`.
 */
import type { ReadingAccess } from "../reading/access.js";
import {
  ARTWORK_MATCHED_INDEX_GROUPS,
  ARTWORK_READING_SCHEMA,
  ARTWORK_SUPPORTED_READING_RULES,
} from "./constants.js";
import type { InstalledArtworkGeneration } from "./store.js";

export type PairingStatus = "verified" | "unverified" | "conflict";

export interface ReadingProvenanceInfo {
  snapshot: string | null;
  indexes: Record<string, string> | null;
}

/** Read `provenance.indexes` from a bound SQLite text snapshot. */
export function readProvenanceFromReading(
  reading: ReadingAccess | null,
): ReadingProvenanceInfo {
  if (!reading?.available) return { snapshot: null, indexes: null };
  try {
    const reader = reading.get();
    const row = reader.db
      .query<{ indexes: string }, []>("select indexes from provenance limit 1")
      .get();
    if (!row?.indexes) return { snapshot: reader.snapshot, indexes: null };
    const parsed: unknown = JSON.parse(row.indexes);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { snapshot: reader.snapshot, indexes: null };
    }
    const indexes: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") indexes[k] = v;
    }
    return { snapshot: reader.snapshot, indexes };
  } catch {
    return { snapshot: reading.snapshot, indexes: null };
  }
}

/**
 * Evaluate three-state cross-snapshot pairing (`verified | unverified | conflict`):
 * - requires supported `readingSchema` (`efdp-reading/v1`) and `readingRules` (`[2]`),
 *   plus all required `ARTWORK_MATCHED_INDEX_GROUPS` declared in the manifest;
 * - `verified`: exact `readingSnapshot` match (with all required comparison groups
 *   declared), or every `matchedIndexGroups` digest matches `provenance.indexes`;
 * - `conflict`: any compared group digest contradicts `provenance.indexes`;
 * - `unverified`: unsupported schema/rules, missing text snapshot, or missing
 *   required/compared group digest.
 */
export function evaluatePairingStatus(
  gen: InstalledArtworkGeneration,
  prov: ReadingProvenanceInfo,
): PairingStatus {
  const pairing = gen.manifest.readingPairing;
  if (
    pairing.readingSchema !== ARTWORK_READING_SCHEMA ||
    !ARTWORK_SUPPORTED_READING_RULES.includes(pairing.readingRules)
  ) {
    return "unverified";
  }
  const declaredSet = new Set(pairing.matchedIndexGroups);
  const hasAllRequiredGroups = ARTWORK_MATCHED_INDEX_GROUPS.every(
    (g) => declaredSet.has(g) && Boolean(pairing.indexDigests[g]),
  );
  if (
    hasAllRequiredGroups &&
    pairing.readingSnapshot &&
    prov.snapshot &&
    pairing.readingSnapshot === prov.snapshot
  ) {
    return "verified";
  }
  if (!prov.indexes) return "unverified";
  let missingAny = !hasAllRequiredGroups;
  for (const group of pairing.matchedIndexGroups) {
    const expected = pairing.indexDigests[group];
    const actual = prov.indexes[group];
    if (!expected || !actual) {
      missingAny = true;
      continue;
    }
    if (actual !== expected) return "conflict";
  }
  return missingAny ? "unverified" : "verified";
}
