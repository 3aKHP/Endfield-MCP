/**
 * Cross-snapshot pairing verification between `efdp-artwork/v1` manifests and
 * bound `efdp-reading/v1` SQLite databases (`docs/admin/artwork-workflow.md` §3.1).
 *
 * Works identically in both multi-generation store mode and single-database
 * `EF_STORY_DB` mode because `provenance.indexes` is a required table of
 * `efdp-reading/v1`.
 */
import type { ReadingAccess } from "../reading/access.js";
import { READING_SCHEMA, SUPPORTED_RULES } from "../reading/contract.js";
import { ARTWORK_MATCHED_INDEX_GROUPS } from "./constants.js";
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
 * - `conflict`: ANY compared group digest contradicts `provenance.indexes`
 *   (checked FIRST — a matching `readingSnapshot` can never override contradictory digests);
 * - `verified`: every required & declared `matchedIndexGroups` digest matches
 *   `provenance.indexes`, or exact `readingSnapshot` match with all required
 *   comparison groups declared and no contradicting index digests;
 * - `unverified`: unsupported schema/rules, missing text snapshot, or missing
 *   required/compared group digest.
 */
export function evaluatePairingStatus(
  gen: InstalledArtworkGeneration,
  prov: ReadingProvenanceInfo,
): PairingStatus {
  const pairing = gen.manifest.readingPairing;
  if (
    pairing.readingSchema !== READING_SCHEMA ||
    !SUPPORTED_RULES.includes(pairing.readingRules)
  ) {
    return "unverified";
  }
  const declaredSet = new Set(pairing.matchedIndexGroups);
  const hasAllRequiredGroups = ARTWORK_MATCHED_INDEX_GROUPS.every(
    (g) => declaredSet.has(g) && Boolean(pairing.indexDigests[g]),
  );
  const snapshotMatches =
    hasAllRequiredGroups &&
    Boolean(pairing.readingSnapshot) &&
    Boolean(prov.snapshot) &&
    pairing.readingSnapshot === prov.snapshot;

  if (prov.indexes) {
    const groupsToCheck = new Set<string>([
      ...ARTWORK_MATCHED_INDEX_GROUPS,
      ...pairing.matchedIndexGroups,
    ]);
    let missingAny = !hasAllRequiredGroups;
    for (const group of groupsToCheck) {
      const expected = pairing.indexDigests[group];
      const actual = prov.indexes[group];
      if (!expected || !actual) {
        missingAny = true;
        continue;
      }
      if (actual !== expected) return "conflict";
    }
    if (!missingAny) return "verified";
    return snapshotMatches ? "verified" : "unverified";
  }
  return snapshotMatches ? "verified" : "unverified";
}
