/**
 * Cross-snapshot pairing verification between `efdp-artwork/v1` manifests and
 * bound `efdp-reading/v1` SQLite databases (`docs/admin/artwork-workflow.md` §3.1).
 *
 * Works identically in both multi-generation store mode and single-database
 * `EF_STORY_DB` mode because `provenance.indexes` is a required table of
 * `efdp-reading/v1`.
 */
import type { ReadingAccess } from "../reading/access.js";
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
 * - `verified`: exact `readingSnapshot` match, or every `matchedIndexGroups` digest
 *   matches `provenance.indexes` verbatim;
 * - `conflict`: any compared group digest contradicts `provenance.indexes`;
 * - `unverified`: missing text snapshot or missing compared group digest.
 */
export function evaluatePairingStatus(
  gen: InstalledArtworkGeneration,
  prov: ReadingProvenanceInfo,
): PairingStatus {
  const pairing = gen.manifest.readingPairing;
  if (
    pairing.readingSnapshot &&
    prov.snapshot &&
    pairing.readingSnapshot === prov.snapshot
  ) {
    return "verified";
  }
  if (!prov.indexes) return "unverified";
  let missingAny = false;
  for (const group of pairing.matchedIndexGroups) {
    const expected = pairing.indexDigests[group];
    const actual = prov.indexes[group];
    if (!actual) {
      missingAny = true;
      continue;
    }
    if (actual !== expected) return "conflict";
  }
  return missingAny ? "unverified" : "verified";
}
