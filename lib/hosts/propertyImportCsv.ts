/**
 * Pure CSV parsing and column mapping, shared by the import page and the
 * server. The browser uses it only to offer a mapping; the server always
 * re-parses the file itself and never trusts a browser result.
 */
export const IMPORT_MAX_BYTES = 1_000_000;
export const IMPORT_MAX_ROWS = 500;
export const IMPORT_MAX_COLUMNS = 100;
/** Matches createPropertyForHost's own default; shown to the host before import. */
export const IMPORT_DEFAULT_CURRENCY = "GBP";

/**
 * The complete allowlist of importable fields. Host identity, listing
 * status, compliance and raw database IDs are deliberately absent, so no
 * column can ever be mapped onto them.
 */
export const IMPORT_FIELDS = [
  { key: "externalReference", label: "Your reference", required: false, aliases: ["reference", "ref", "unitid", "unitref", "propertyref", "propertycode"] },
  { key: "name", label: "Property name", required: true, aliases: ["title", "listingname", "property"] },
  { key: "propertyType", label: "Property type", required: false, aliases: ["type"] },
  { key: "description", label: "Description", required: false, aliases: ["summary"] },
  { key: "addressLine1", label: "Address line 1", required: false, aliases: ["address", "address1", "street"] },
  { key: "addressLine2", label: "Address line 2", required: false, aliases: ["address2"] },
  { key: "city", label: "City", required: true, aliases: [] },
  { key: "district", label: "District", required: false, aliases: ["neighbourhood", "neighborhood", "area"] },
  { key: "postalTown", label: "Postal town", required: false, aliases: ["town"] },
  { key: "county", label: "County", required: false, aliases: [] },
  { key: "postcode", label: "Postcode", required: false, aliases: ["postalcode", "zip", "zipcode"] },
  { key: "countryCode", label: "Country code", required: false, aliases: ["country"] },
  { key: "latitude", label: "Latitude", required: false, aliases: ["lat"] },
  { key: "longitude", label: "Longitude", required: false, aliases: ["lng", "lon", "long"] },
  { key: "maxGuests", label: "Max guests", required: true, aliases: ["guests", "sleeps", "capacity", "maximumguests"] },
  { key: "bedrooms", label: "Bedrooms", required: true, aliases: [] },
  { key: "bathrooms", label: "Bathrooms", required: true, aliases: ["baths"] },
  { key: "nightlyPrice", label: "Nightly price", required: true, aliases: ["price", "rate", "nightlyrate", "basenightlyprice", "pricepernight"] },
  { key: "cleaningFee", label: "Cleaning fee", required: false, aliases: ["cleaning"] },
  { key: "currency", label: "Currency", required: false, aliases: ["currencycode"] },
  { key: "minStayNights", label: "Minimum stay (nights)", required: false, aliases: ["minstay", "minimumstay", "minnights"] },
  { key: "maxStayNights", label: "Maximum stay (nights)", required: false, aliases: ["maxstay", "maximumstay", "maxnights"] },
  { key: "checkInTime", label: "Check-in time", required: false, aliases: ["checkin"] },
  { key: "checkOutTime", label: "Check-out time", required: false, aliases: ["checkout"] },
  { key: "cancellationPolicy", label: "Cancellation policy", required: false, aliases: ["cancellation", "policy"] },
  { key: "amenities", label: "Amenities", required: false, aliases: [] },
  { key: "houseRules", label: "House rules", required: false, aliases: ["rules"] },
] as const;

export type ImportField = (typeof IMPORT_FIELDS)[number]["key"];
export type ColumnMapping = Partial<Record<ImportField, string>>;
export type CsvRecord = { rowNumber: number; cells: string[] };
export type ParsedCsv = { headers: string[]; records: CsvRecord[] };

export class CsvFormatError extends Error {}

function detectDelimiter(text: string): string {
  let commas = 0, semicolons = 0, tabs = 0;
  let quoted = false;
  for (const character of text) {
    if (character === '"') quoted = !quoted;
    else if (quoted) continue;
    else if (character === "\n" || character === "\r") break;
    else if (character === ",") commas++;
    else if (character === ";") semicolons++;
    else if (character === "\t") tabs++;
  }
  if (tabs > commas && tabs > semicolons) return "\t";
  return semicolons > commas ? ";" : ",";
}

function readRecords(text: string): string[][] {
  const delimiter = detectDelimiter(text);
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let state: "start" | "plain" | "quoted" | "closed" = "start";

  const endCell = () => { record.push(cell); cell = ""; state = "start"; };
  const endRecord = () => { endCell(); records.push(record); record = []; };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (state === "quoted") {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else state = "closed";
      continue;
    }
    if (c === delimiter) { endCell(); continue; }
    if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRecord();
      continue;
    }
    if (state === "closed") {
      if (c === " ") continue;
      throw new CsvFormatError(`Row ${records.length + 1}: unexpected text after a closing quote.`);
    }
    if (c === '"' && state === "start") { cell = ""; state = "quoted"; continue; }
    cell += c;
    if (c !== " ") state = "plain";
  }
  if ((state as string) === "quoted") {
    throw new CsvFormatError(`Row ${records.length + 1}: a quoted value is never closed.`);
  }
  if (cell !== "" || record.length > 0 || state !== "start") endRecord();
  return records;
}

// A lone UTF-16 surrogate cannot be stored by PostgreSQL.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Row numbers match the spreadsheet: the header is row 1. */
export function parseCsv(source: string): ParsedCsv {
  const text = source.replace(/^﻿/, "");
  if (text.includes("\u0000") || LONE_SURROGATE.test(text)) {
    throw new CsvFormatError("The file is not valid text. Save it as CSV UTF-8 and try again.");
  }
  const raw = readRecords(text);
  const headers = (raw[0] ?? []).map((header) => header.trim());
  if (headers.every((header) => header === "")) {
    throw new CsvFormatError("The first row must contain column headings.");
  }
  if (headers.length > IMPORT_MAX_COLUMNS) {
    throw new CsvFormatError(`The file has more than ${IMPORT_MAX_COLUMNS} columns.`);
  }
  const seen = new Set<string>();
  for (const header of headers) {
    const key = header.toLowerCase();
    if (key && seen.has(key)) {
      throw new CsvFormatError(`The column heading "${header}" appears more than once.`);
    }
    seen.add(key);
  }
  const records = raw
    .map((cells, index) => ({ rowNumber: index + 1, cells }))
    .slice(1)
    .filter(({ cells }) => cells.some((value) => value.trim() !== ""));
  if (records.length === 0) {
    throw new CsvFormatError("The file has no property rows.");
  }
  if (records.length > IMPORT_MAX_ROWS) {
    throw new CsvFormatError(`The file has ${records.length} rows. Import at most ${IMPORT_MAX_ROWS} at a time.`);
  }
  return { headers, records };
}

const headingKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

export function suggestMapping(headers: string[]): ColumnMapping {
  const mapping: ColumnMapping = {};
  const used = new Set<string>();
  const assign = (field: ImportField, candidates: string[]) => {
    if (mapping[field]) return;
    const match = headers.find((header) =>
      header !== "" && !used.has(header) && candidates.includes(headingKey(header)));
    if (match) { mapping[field] = match; used.add(match); }
  };
  // Exact names win over aliases.
  for (const field of IMPORT_FIELDS) assign(field.key, [headingKey(field.key), headingKey(field.label)]);
  for (const field of IMPORT_FIELDS) assign(field.key, [...field.aliases]);
  return mapping;
}

/** Returns a problem description, or null when the mapping is usable. */
export function mappingProblem(headers: string[], mapping: ColumnMapping): string | null {
  for (const field of IMPORT_FIELDS) {
    const header = mapping[field.key];
    if (header === undefined) {
      if (field.required) return `Choose a column for "${field.label}".`;
    } else if (header === "" || !headers.includes(header)) {
      return `The column chosen for "${field.label}" is not in this file.`;
    }
  }
  const chosen = Object.values(mapping);
  const repeated = chosen.find((header, index) => chosen.indexOf(header) !== index);
  return repeated ? `The column "${repeated}" is mapped to more than one field.` : null;
}

export function ignoredColumns(headers: string[], mapping: ColumnMapping): string[] {
  const used = new Set(Object.values(mapping));
  return headers.filter((header) => header !== "" && !used.has(header));
}
