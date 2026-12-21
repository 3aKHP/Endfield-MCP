/** Deterministic sorting and search matching for `ef_artwork(action="list")`. */
import { compareCodeUnits, type ArtworkEntry } from "./contract.js";

const GROUP_RANK: Readonly<Record<string, number>> = {
  character: 0,
  sns: 1,
  reading: 2,
};

export function compareArtworksForList(a: ArtworkEntry, b: ArtworkEntry): number {
  const ga = GROUP_RANK[a.group] ?? 99;
  const gb = GROUP_RANK[b.group] ?? 99;
  if (ga !== gb) return ga - gb;
  const kc = compareCodeUnits(a.kind, b.kind);
  if (kc !== 0) return kc;
  return compareCodeUnits(a.id, b.id);
}

export function matchesArtworkQuery(art: ArtworkEntry, q: string): boolean {
  if (!q) return true;
  if (art.id.toLowerCase().includes(q)) return true;
  if (art.title.toLowerCase().includes(q)) return true;
  if (art.subject?.charId?.toLowerCase().includes(q)) return true;
  if (art.subject?.names) {
    for (const name of Object.values(art.subject.names)) {
      if (name.toLowerCase().includes(q)) return true;
    }
  }
  for (const ref of art.references) {
    if (ref.scheme === "character_id" && ref.charId.toLowerCase().includes(q)) return true;
    if (
      ref.scheme === "sns_node" &&
      (ref.scene.toLowerCase().includes(q) || ref.rawRef.toLowerCase().includes(q))
    ) {
      return true;
    }
    if (
      ref.scheme === "reading_tag" &&
      (ref.richContentId.toLowerCase().includes(q) ||
        ref.textKey.toLowerCase().includes(q) ||
        ref.rawTag.toLowerCase().includes(q))
    ) {
      return true;
    }
  }
  return false;
}
