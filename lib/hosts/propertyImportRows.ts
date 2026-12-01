import { createPropertySchema } from "../validation/schemas";
import type { PropertyInput } from "./hostProperties";
import { IMPORT_DEFAULT_CURRENCY, IMPORT_FIELDS, type ColumnMapping, type CsvRecord, type ImportField } from "./propertyImportCsv";

export type RowError = { field: string | null; message: string };
export type SourceValues = Partial<Record<ImportField, string>>;
export type ImportLookups = {
  amenities: { id: string; name: string; slug: string }[];
  policies: { id: string; name: string }[];
};
export type ImportPropertyInput = Omit<PropertyInput, "status">;
export type ValidatedRow =
  | { ok: true; input: ImportPropertyInput; externalReference: string | null }
  | { ok: false; errors: RowError[]; externalReference: string | null };

const INTEGER_FIELDS = ["maxGuests", "bedrooms", "minStayNights", "maxStayNights"] as const;
const MONEY_FIELDS = ["nightlyPrice", "cleaningFee"] as const;
const PROPERTY_TYPES = ["Apartment", "House", "Hotel", "Aparthotel"];
const POSTGRES_INTEGER_MAX = 2_147_483_647;
const MAX_REFERENCE_LENGTH = 100;

/** Only mapped, non-blank cells are read or retained. */
export function readSourceValues(record: CsvRecord, headers: string[], mapping: ColumnMapping): SourceValues {
  const values: SourceValues = {};
  for (const { key } of IMPORT_FIELDS) {
    const header = mapping[key];
    if (header === undefined) continue;
    const value = (record.cells[headers.indexOf(header)] ?? "").trim();
    // Blank means "not supplied". Passing "" through z.coerce.number() would
    // silently turn a missing bedroom or bathroom count into zero.
    if (value !== "") values[key] = value;
  }
  return values;
}

export function hasUnexpectedCells(record: CsvRecord, headers: string[]): boolean {
  return record.cells.slice(headers.length).some((value) => value.trim() !== "");
}

const lookupKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Stricter than the JSON form where CSV text needs it (number formats, column
 * capacities, names instead of IDs). createPropertySchema remains the
 * authority on what a valid property is.
 */
export function validateRow(values: SourceValues, lookups: ImportLookups, unexpectedCells = false): ValidatedRow {
  const errors: RowError[] = [];
  const fail = (field: ImportField, message: string) => errors.push({ field, message });
  const failed = (field: string) => errors.some((error) => error.field === field);
  const candidate: Record<string, unknown> = {};

  if (unexpectedCells) {
    errors.push({ field: null, message: "This row has more values than the header row. Quote any value containing the separator." });
  }
  for (const { key, label, required } of IMPORT_FIELDS) {
    if (required && values[key] === undefined) fail(key, `${label} is required`);
  }
  for (const { key } of IMPORT_FIELDS) {
    if (key === "externalReference" || key === "amenities" || key === "cancellationPolicy") continue;
    if (values[key] !== undefined) candidate[key] = values[key];
  }

  const number = (field: ImportField, pattern: RegExp, limit: number, message: string) => {
    const value = values[field];
    if (value === undefined) return;
    if (!pattern.test(value) || Math.abs(Number(value)) > limit) fail(field, message);
  };
  for (const field of INTEGER_FIELDS) {
    number(field, /^\d+$/, POSTGRES_INTEGER_MAX, "Use a whole number, for example 2");
  }
  for (const field of MONEY_FIELDS) {
    number(field, /^\d+(\.\d{1,2})?$/, 9_999_999_999.99, "Use digits only, for example 1200.50, without a currency symbol or thousands separator");
  }
  number("bathrooms", /^\d+(\.\d)?$/, 999.9, "Use a number with at most one decimal place, for example 1.5");
  number("latitude", /^-?\d+(\.\d+)?$/, 90, "Latitude must be between -90 and 90, for example 53.4084");
  number("longitude", /^-?\d+(\.\d+)?$/, 180, "Longitude must be between -180 and 180, for example -2.9916");

  if (values.countryCode && !/^[A-Za-z]{2}$/.test(values.countryCode)) fail("countryCode", "Use a 2-letter ISO country code, for example GB");
  if (values.currency && !/^[A-Za-z]{3}$/.test(values.currency)) fail("currency", "Use a 3-letter ISO currency code, for example GBP");
  if (values.countryCode) candidate.countryCode = values.countryCode.toUpperCase();
  // Stored explicitly, so the currency previewed is the currency imported.
  candidate.currency = (values.currency ?? IMPORT_DEFAULT_CURRENCY).toUpperCase();

  for (const field of ["checkInTime", "checkOutTime"] as const) {
    const value = values[field];
    if (value === undefined) continue;
    const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(value);
    if (!match) fail(field, "Use 24-hour HH:MM, for example 15:00");
    else candidate[field] = `${match[1].padStart(2, "0")}:${match[2]}`;
  }

  if (values.propertyType) {
    const supplied = values.propertyType;
    candidate.propertyType = PROPERTY_TYPES.find((type) => type.toLowerCase() === supplied.toLowerCase()) ?? supplied;
  }
  if (values.cancellationPolicy) {
    const key = lookupKey(values.cancellationPolicy);
    const policy = lookups.policies.find((option) => lookupKey(option.name) === key);
    if (policy) candidate.cancellationPolicyId = policy.id;
    else fail("cancellationPolicy", `Unknown cancellation policy. Use one of: ${lookups.policies.map((option) => option.name).join(", ")}`);
  }
  if (values.amenities) {
    const ids = new Set<string>();
    const unknown: string[] = [];
    for (const name of values.amenities.split(/[;,|\r\n]+/).map((part) => part.trim()).filter(Boolean)) {
      const key = lookupKey(name);
      const amenity = lookups.amenities.find((option) => lookupKey(option.name) === key || lookupKey(option.slug) === key);
      if (amenity) ids.add(amenity.id);
      else unknown.push(name);
    }
    if (unknown.length) fail("amenities", `Unknown amenities: ${unknown.join(", ")}`);
    candidate.amenityIds = [...ids];
  }

  const externalReference = values.externalReference ?? null;
  if (externalReference && externalReference.length > MAX_REFERENCE_LENGTH) {
    fail("externalReference", `Your reference must be ${MAX_REFERENCE_LENGTH} characters or fewer`);
  }

  const parsed = createPropertySchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0] ?? "");
      if (!failed(field)) errors.push({ field: field || null, message: issue.message });
    }
  }
  if (errors.length > 0 || !parsed.success) return { ok: false, errors, externalReference };
  const { status: _status, ...input } = parsed.data;
  return { ok: true, input, externalReference };
}
