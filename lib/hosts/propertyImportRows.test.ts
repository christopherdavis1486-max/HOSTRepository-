import test from "node:test";
import assert from "node:assert/strict";
import { IMPORT_FIELDS, CsvFormatError, ignoredColumns, mappingProblem, parseCsv, suggestMapping } from "./propertyImportCsv";
import { compareCandidates, findDuplicates, prepareTarget } from "./propertyImportDuplicates";
import { hasUnexpectedCells, readSourceValues, validateRow } from "./propertyImportRows";

const lookups = {
  amenities: [
    { id: "0b9d2a52-35f3-4d0a-9a4e-0f9d7e1e6a01", name: "Wi-Fi", slug: "wifi" },
    { id: "0b9d2a52-35f3-4d0a-9a4e-0f9d7e1e6a02", name: "Balcony / terrace", slug: "balcony-terrace" },
  ],
  policies: [{ id: "0b9d2a52-35f3-4d0a-9a4e-0f9d7e1e6a03", name: "Flexible" }],
};
const valid = { name: "Flat 1", city: "Liverpool", maxGuests: "2", bedrooms: "0", bathrooms: "1.5", nightlyPrice: "99.50" };
const errorsFor = (values: Record<string, string>) => {
  const result = validateRow(values, lookups);
  return result.ok ? [] : result.errors.map((error) => error.field);
};

test("parses quotes, escaped quotes, embedded newlines, BOM and CRLF with spreadsheet row numbers", () => {
  const parsed = parseCsv('﻿name,description\r\n"A, B","said ""hi""\nthere"\r\n\r\nC,\r\n');
  assert.deepEqual(parsed.headers, ["name", "description"]);
  assert.deepEqual(parsed.records, [
    { rowNumber: 2, cells: ["A, B", 'said "hi"\nthere'] },
    { rowNumber: 4, cells: ["C", ""] },
  ]);
});

test("detects semicolon and tab separators", () => {
  assert.deepEqual(parseCsv("a;b\n1,5;2").records[0].cells, ["1,5", "2"]);
  assert.deepEqual(parseCsv("a\tb\n1\t2").records[0].cells, ["1", "2"]);
});

test("rejects malformed, empty, oversized and ambiguous files", () => {
  for (const csv of ['a,b\n"x,y', 'a,b\n"x"y,1', "a,A\n1,2", "a,b\n", ",\n1,2", "a,b\n1,\u0000", "a\n\uD800",
    "a\n" + "x\n".repeat(501)]) {
    assert.throws(() => parseCsv(csv), CsvFormatError, JSON.stringify(csv.slice(0, 20)));
  }
  assert.equal(parseCsv("a\n" + "x\n".repeat(500)).records.length, 500);
});

test("maps known headings; never maps host identity or status", () => {
  const headers = ["Title", "City", "Sleeps", "Bedrooms", "Baths", "Price", "host_id", "hostProfileId", "status", "id"];
  const mapping = suggestMapping(headers);
  assert.equal(mapping.name, "Title");
  assert.equal(mapping.maxGuests, "Sleeps");
  assert.equal(mappingProblem(headers, mapping), null);
  assert.deepEqual(ignoredColumns(headers, mapping), ["host_id", "hostProfileId", "status", "id"]);
  const keys = IMPORT_FIELDS.map((field) => field.key as string);
  for (const forbidden of ["hostId", "hostProfileId", "status", "id", "slug", "amenityIds", "cancellationPolicyId"]) {
    assert.ok(!keys.includes(forbidden));
  }
});

test("mapping must cover required fields, exist in the file and not repeat a column", () => {
  assert.match(mappingProblem(["a"], {})!, /Property name/);
  const mapping = { name: "a", city: "b", maxGuests: "c", bedrooms: "d", bathrooms: "e", nightlyPrice: "f" };
  assert.equal(mappingProblem([..."abcdef"], mapping), null);
  assert.match(mappingProblem([..."abcdef"], { ...mapping, city: "a" })!, /more than one/);
  assert.match(mappingProblem([..."abcdef"], { ...mapping, county: "z" })!, /not in this file/);
});

test("reads only mapped, non-blank cells and flags shifted rows", () => {
  const record = { rowNumber: 2, cells: [" Flat ", "secret bank details", " "] };
  assert.deepEqual(readSourceValues(record, ["n", "x", "c"], { name: "n", city: "c" }), { name: "Flat" });
  assert.equal(hasUnexpectedCells(record, ["n", "x"]), false);
  assert.equal(hasUnexpectedCells({ rowNumber: 2, cells: ["a", "b"] }, ["n"]), true);
});

test("accepts a valid row and resolves names to IDs without a status", () => {
  const result = validateRow({
    ...valid, propertyType: "apartment", currency: "gbp", checkInTime: "9:00",
    amenities: "wifi; Balcony / Terrace; Wi-Fi", cancellationPolicy: "flexible", externalReference: "U-1",
  }, lookups);
  assert.ok(result.ok);
  assert.equal(result.input.nightlyPrice, 99.5);
  assert.equal(result.input.bedrooms, 0);
  assert.equal(result.input.propertyType, "Apartment");
  assert.equal(result.input.currency, "GBP");
  assert.equal(result.input.checkInTime, "09:00");
  assert.deepEqual(result.input.amenityIds, lookups.amenities.map((amenity) => amenity.id));
  assert.equal(result.input.cancellationPolicyId, lookups.policies[0].id);
  assert.equal(result.externalReference, "U-1");
  assert.ok(!("status" in result.input) && !("externalReference" in result.input));
});

test("a missing currency becomes the explicit default and is part of the stored input", () => {
  const result = validateRow(valid, lookups);
  assert.ok(result.ok);
  assert.equal(result.input.currency, "GBP");
  const euros = validateRow({ ...valid, currency: "eur" }, lookups);
  assert.ok(euros.ok);
  assert.equal(euros.input.currency, "EUR");
});

test("a blank required number is an error, never zero", () => {
  const { bedrooms: _b, bathrooms: _c, ...rest } = valid;
  assert.deepEqual(errorsFor(rest), ["bedrooms", "bathrooms"]);
});

test("reports every row error once, with its field", () => {
  for (const [field, value] of [
    ["maxGuests", "0"], ["maxGuests", "2.5"], ["maxGuests", "0x10"], ["maxGuests", "9999999999"], ["bedrooms", "-1"],
    ["bathrooms", "1.25"], ["nightlyPrice", "£99"], ["nightlyPrice", "1,200"], ["nightlyPrice", "0"],
    ["nightlyPrice", "1e3"], ["nightlyPrice", "1.005"], ["nightlyPrice", "99999999999"], ["countryCode", "GBR"],
    ["currency", "12"], ["checkInTime", "25:00"], ["checkOutTime", "11:00 foo"], ["latitude", "91"],
    ["amenities", "wifi;Helipad"], ["cancellationPolicy", "Unknown"], ["minStayNights", "366"],
    ["externalReference", "x".repeat(101)], ["name", "x".repeat(201)],
  ]) {
    const values = { ...valid, [field]: value } as Record<string, string>;
    if (field === "latitude") values.longitude = "1";
    assert.deepEqual(errorsFor(values), [field], `${field}=${value.slice(0, 20)}`);
  }
  assert.deepEqual(errorsFor({ ...valid, latitude: "53" }), ["longitude"]);
  assert.deepEqual(errorsFor({ ...valid, minStayNights: "5", maxStayNights: "2" }), ["maxStayNights"]);
  assert.equal(validateRow(valid, lookups, true).ok, false);
});

test("duplicate rules: shared reference, or name and city without a conflicting address", () => {
  const reason = (a: any, b: any) => compareCandidates(a, b)?.reason ?? null;
  const base = { name: "Flat 1", city: "Liverpool", addressLine1: "10 High St", postcode: "L1 1AA" };
  assert.equal(reason(base, { ...base, name: " FLAT-1 ", postcode: "l11aa" }), "name_and_location");
  assert.equal(reason(base, { name: "Flat 1", city: "liverpool" }), "name_and_location");
  assert.equal(reason(base, { ...base, addressLine1: "11 High St" }), null);
  assert.equal(reason({ ...base, addressLine2: "Unit A" }, { ...base, addressLine2: "Unit B" }), null);
  assert.equal(reason(base, { ...base, city: "Leeds" }), null);
  assert.equal(reason({ ...base, externalReference: "a1" }, { name: "Other", city: "X", externalReference: "A1 " }), "external_reference");
  assert.equal(reason({ name: "\u00c9t\u00e9", city: "Z" }, { name: "Ete", city: "Z" }), null);
});

test("different references are still reported as a likely duplicate, and labelled", () => {
  const base = { name: "Flat 1", city: "Liverpool", addressLine1: "10 High St" };
  assert.deepEqual(
    compareCandidates({ ...base, externalReference: "OLD-1" }, { ...base, externalReference: "NEW-1" }),
    { reason: "name_and_location", referencesDiffer: true }
  );
  assert.equal(compareCandidates({ ...base, externalReference: "OLD-1" }, base)!.referencesDiffer, false);
});

test("a fingerprint changes with the row, the match identity or the match content, but not with key order", () => {
  const input: any = { name: "A", city: "X", nightlyPrice: 100, maxGuests: 2 };
  const target = (extra = {}) => prepareTarget({ key: "property:1", propertyId: "1", rowNumber: null, name: "A", city: "X", ...extra });
  const print = (row: any, targets: any[], reference: string | null = null) => findDuplicates(row, reference, targets)!.fingerprint;
  const original = print(input, [target()]);
  assert.equal(print({ maxGuests: 2, nightlyPrice: 100, city: "X", name: "A" }, [target()]), original);
  assert.notEqual(print({ ...input, nightlyPrice: 101 }, [target()]), original);
  assert.notEqual(print(input, [target()], "REF"), original);
  assert.notEqual(print(input, [target({ key: "property:2" })]), original);
  assert.notEqual(print(input, [target({ postcode: "L1 1AA" })]), original);
  assert.notEqual(print(input, [target(), target({ key: "property:2" })]), original);
  assert.equal(findDuplicates(input, null, [target({ city: "Y" })]), null);
  // A row of this batch keeps its identity once it has become a property.
  assert.equal(
    print(input, [target({ key: "row:2", propertyId: null, rowNumber: 2 })]),
    print(input, [target({ key: "row:2", propertyId: "new", rowNumber: 2 })])
  );
});
