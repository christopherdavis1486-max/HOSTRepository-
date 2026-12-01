import crypto from "crypto";
import type { ImportPropertyInput } from "./propertyImportRows";

export type DuplicateCandidate = {
  name?: string | null;
  city?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  postcode?: string | null;
  externalReference?: string | null;
};
export type DuplicateReason = "external_reference" | "name_and_location";

/**
 * `key` identifies the match itself. A row of the same batch keeps its
 * "row:<n>" key after it becomes a property, so importing an earlier row does
 * not by itself look like a different match.
 */
export type MatchTarget = DuplicateCandidate & { key: string; propertyId: string | null; rowNumber: number | null };
export type DuplicateMatch = MatchTarget & { reason: DuplicateReason; referencesDiffer: boolean };
export type DuplicateMatchSummary = { total: number; items: DuplicateMatch[] };
export type DuplicateState = {
  reason: DuplicateReason;
  propertyId: string | null;
  rowNumber: number | null;
  matches: DuplicateMatchSummary;
  fingerprint: string;
};

const MAX_DISPLAYED_MATCHES = 10;

const textKey = (value: string | null | undefined) =>
  (value ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim() ||
  (value ?? "").trim().toLowerCase();

function normalize(value: DuplicateCandidate) {
  return {
    name: textKey(value.name),
    city: textKey(value.city),
    addressLine1: textKey(value.addressLine1),
    addressLine2: textKey(value.addressLine2),
    postcode: textKey(value.postcode).replace(/ /g, ""),
    externalReference: (value.externalReference ?? "").normalize("NFKC").trim().toLowerCase(),
  };
}
type Normalized = ReturnType<typeof normalize>;
export type PreparedTarget = { target: MatchTarget; normalized: Normalized };

export const prepareTarget = (target: MatchTarget): PreparedTarget => ({ target, normalized: normalize(target) });

const conflicts = (left: string, right: string) => left !== "" && right !== "" && left !== right;

function compare(a: Normalized, b: Normalized): { reason: DuplicateReason; referencesDiffer: boolean } | null {
  if (a.externalReference && a.externalReference === b.externalReference) {
    return { reason: "external_reference", referencesDiffer: false };
  }
  // A missing address part is not a difference; a contradicting one is.
  if (a.name !== b.name || a.city !== b.city || conflicts(a.addressLine1, b.addressLine1) ||
      conflicts(a.addressLine2, b.addressLine2) || conflicts(a.postcode, b.postcode)) return null;
  // Different references do not rule a duplicate out: the host decides.
  return { reason: "name_and_location", referencesDiffer: conflicts(a.externalReference, b.externalReference) };
}

export function compareCandidates(a: DuplicateCandidate, b: DuplicateCandidate) {
  return compare(normalize(a), normalize(b));
}

/** JSON with sorted keys, so a value read back from JSONB hashes identically. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => [key, canonical(item)])
  );
}

/**
 * All current matches for a row, or null when there are none. The fingerprint
 * covers the row's full content and every match's identity and content, so an
 * approval of one fingerprint cannot stand for a different row or match.
 */
export function findDuplicates(
  input: ImportPropertyInput, externalReference: string | null, targets: PreparedTarget[]
): DuplicateState | null {
  const candidate = normalize({ ...input, externalReference });
  const found: { match: DuplicateMatch; normalized: Normalized }[] = [];
  for (const { target, normalized } of targets) {
    const result = compare(candidate, normalized);
    if (result) found.push({ match: { ...target, ...result }, normalized });
  }
  if (found.length === 0) return null;
  found.sort((a, b) => Number(b.match.reason === "external_reference") - Number(a.match.reason === "external_reference"));

  const evidence = {
    row: JSON.parse(JSON.stringify({ input, externalReference })),
    matches: found
      .map(({ match, normalized }) => ({ key: match.key, reason: match.reason, referencesDiffer: match.referencesDiffer, normalized }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  };
  const matches = found.map(({ match }) => match);
  return {
    reason: matches[0].reason,
    propertyId: matches[0].propertyId,
    rowNumber: matches[0].rowNumber,
    matches: { total: matches.length, items: matches.slice(0, MAX_DISPLAYED_MATCHES) },
    fingerprint: crypto.createHash("sha256").update(JSON.stringify(canonical(evidence)), "utf8").digest("hex"),
  };
}
