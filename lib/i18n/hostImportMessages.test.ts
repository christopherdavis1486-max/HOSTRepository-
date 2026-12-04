import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SUPPORTED_LOCALES } from "./config";
import { hasHostTranslation, hostDictionary } from "./hostMessages";
import { IMPORT_MESSAGE_TEMPLATES, importTemplateTranslations, importTranslations } from "./hostImportMessages";
import {
  CsvFormatError, IMPORT_FIELDS, IMPORT_MAX_COLUMNS, IMPORT_MAX_ROWS, mappingProblem, parseCsv, type ColumnMapping,
} from "../hosts/propertyImportCsv";
import { validateRow } from "../hosts/propertyImportRows";

// Database-free: reads source files as text and calls only pure CSV and row validation.
const LOCALES = ["de", "fr", "es", "it", "nl"] as const;
const read = (path: string) => fs.readFileSync(path, "utf8");

function assertTranslated(messages: Iterable<string>, what: string) {
  const missing = LOCALES.flatMap((locale) =>
    [...new Set(messages)].filter((message) => !hasHostTranslation(locale, message)).map((message) => `${locale}: ${message}`));
  assert.deepEqual(missing, [], `${what} without a translation`);
}

/**
 * Static strings passed to ht(): each "…", '…' or `…` literal (a template only
 * when it has no ${…}) at the top level of the call's argument, including both
 * branches of a ternary and calls that span lines. Brackets inside a literal do
 * not end the call. Not collected: a literal compared with ==, ===, != or !==,
 * a literal inside a nested call, and dynamic values (variables, lookups,
 * interpolated templates), which a text scan cannot resolve. The page's label
 * constants are read separately below.
 */
function htLiterals(source: string): string[] {
  const found: string[] = [];
  for (const call of source.matchAll(/(?<![\w.$])ht\(/g)) {
    let depth = 0;
    let recent = ""; // The last few non-space characters, to spot a comparison.
    for (let i = (call.index ?? 0) + 3; i < source.length; i++) {
      const character = source[i];
      if (character === '"' || character === "'" || character === "`") {
        let end = i + 1;
        let text = "";
        let dynamic = false;
        while (end < source.length && source[end] !== character) {
          if (source[end] === "\\") { text += source[end + 1]; end += 2; continue; }
          if (character === "`" && source[end] === "$" && source[end + 1] === "{") dynamic = true;
          text += source[end++];
        }
        const compared = /[!=]=$/.test(recent) || /^\s*[!=]=/.test(source.slice(end + 1, end + 8));
        if (depth === 0 && !dynamic && !compared) found.push(text);
        recent = "";
        i = end;
        continue;
      }
      if (character === "(") depth++;
      if (character === ")" && depth-- === 0) break;
      if (!/\s/.test(character)) recent = (recent + character).slice(-3);
    }
  }
  return found;
}

test("the ht() scan reads every quote style and multi-line calls, and skips what is not shown", () => {
  const source = [
    'ht("double")',
    "ht('single')",
    "ht(`template`)",
    "ht(`dynamic ${value}`)",
    'ht(\n  "multi-line"\n)',
    "ht(status === \"compared\" ? \"yes\" : 'no')",
    'ht("left" === status ? "a" : "b")',
    'ht(format("nested"))',
    'ht("with (brackets) inside")',
    "ht(label)",
    'object.ht("method")',
    'what("not ht")',
  ].join("\n");
  assert.deepEqual(htLiterals(source), ["double", "single", "template", "multi-line", "yes", "no", "a", "b", "with (brackets) inside"]);
});

const constantValues = (source: string, name: string) =>
  [...source.slice(source.indexOf(`const ${name}`)).split("};")[0].matchAll(/:\s*"([^"]+)"/g)].map((match) => match[1]);

test("every import page string is translated in every locale", () => {
  const page = read("app/host/properties/import/page.tsx");
  const strings = [
    ...htLiterals(page),
    ...constantValues(page, "STATUS_LABELS"),
    ...constantValues(page, "BATCH_LABELS"),
    // Errors the page raises itself, before any request.
    ...[...page.matchAll(/RequestError\(([^;]*?)\);/g)].flatMap((match) => [...match[1].matchAll(/"([^"]+)"/g)].map((literal) => literal[1])),
    // Mapping labels, "All values" labels and the property types the import recognises.
    ...IMPORT_FIELDS.map((field) => field.label),
    ...[...read("lib/hosts/propertyImportRows.ts").matchAll(/PROPERTY_TYPES = \[([^\]]*)\]/g)]
      .flatMap((match) => [...match[1].matchAll(/"([^"]+)"/g)].map((literal) => literal[1])),
    // The entry point on the properties page.
    "Import CSV",
  ];
  assert.ok(strings.includes("Check and preview") && strings.includes("Needs correction") && strings.includes("Aparthotel"),
    "the page scan found the import strings");
  assert.ok(!strings.includes("propertyType") && !strings.includes("importing"), "values that are not shown are not scanned");
  assert.match(read("app/host/properties/page.tsx"), /ht\("Import CSV"\)/);
  assertTranslated(strings, "Import page strings");
  // The recent-imports count carries values, so the scan above cannot see it.
  assert.match(page, /ht\(`Imported: \$\{[^}]+\} of \$\{[^}]+\}`\)/);
  assertTranslated(["Imported: 0 of 1", "Imported: 3 of 10", "Imported: 500 of 500"], "Recent-imports count");
});

const literalPattern = String.raw`(?:"((?:[^"\\]|\\.)*)"|\x60((?:[^\x60\\]|\\.)*)\x60)`;
/**
 * Call forms whose message is a "…" or `…` literal, on one line or across
 * lines (\s matches line breaks). A message passed in a variable, such as
 * error.message, is not seen here; the next test covers those by running the
 * real CSV and row checks.
 */
const MESSAGE_CALLS = [
  new RegExp(String.raw`new PropertyImportError\(\s*"[A-Z_]+",\s*${literalPattern}`, "g"),
  new RegExp(String.raw`importError\(\s*"[A-Z_]+",\s*${literalPattern}`, "g"),
  new RegExp(String.raw`new CsvFormatError\(\s*${literalPattern}`, "g"),
  new RegExp(String.raw`\bfail\(\s*(?:[\w.]+|"[\w.]+"),\s*${literalPattern}`, "g"),
  // validateRow's number(field, pattern, limit, message): the message is the last argument.
  new RegExp(String.raw`\bnumber\([^;]*?,\s*${literalPattern}\s*\);`, "g"),
  new RegExp(String.raw`\{\s*field:\s*null,\s*message:\s*${literalPattern}`, "g"),
];

function scanMessages(source: string): string[] {
  return MESSAGE_CALLS.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1] ?? sample(match[2])));
}

test("the server-message scan reads calls written across lines", () => {
  const source = [
    "throw new PropertyImportError(",
    '  "IMPORT_BUSY",',
    '  "Busy across lines.",',
    "  409",
    ");",
    "number(",
    '  "bathrooms",',
    "  /^\\d+(\\.\\d)?$/,",
    "  999.9,",
    '  "Number across lines."',
    ");",
    "fail(",
    "  field,",
    "  `${label} is required`",
    ");",
    "errors.push({",
    "  field: null,",
    '  message: "Pushed across lines.",',
    "});",
    "throw new CsvFormatError(message);",
  ].join("\n");
  assert.deepEqual(scanMessages(source).sort(),
    ["Busy across lines.", "Number across lines.", "Property name is required", "Pushed across lines."]);
});

/** Fills ${...} with a value of the kind the message would show. */
function sample(template: string) {
  return template.replace(/\$\{([^}]*)\}/g, (_, expression: string) => {
    if (expression === "IMPORT_MAX_COLUMNS") return String(IMPORT_MAX_COLUMNS);
    if (expression === "IMPORT_MAX_ROWS") return String(IMPORT_MAX_ROWS);
    if (expression === "MAX_REFERENCE_LENGTH") return "100";
    if (/label/.test(expression)) return "Property name";
    if (/length|rowNumber/.test(expression)) return "7";
    return "Sample value";
  });
}

test("every import message the server or the CSV reader can show a host is translated", () => {
  const files = [
    "lib/hosts/propertyImports.ts", "lib/hosts/propertyImportRoutes.ts",
    "lib/hosts/propertyImportCsv.ts", "lib/hosts/propertyImportRows.ts",
    "app/api/host/property-imports/route.ts", "app/api/host/property-imports/[batchId]/route.ts",
    "app/api/host/property-imports/[batchId]/approvals/route.ts", "app/api/host/property-imports/[batchId]/import/route.ts",
  ];
  const messages = files.flatMap((file) => scanMessages(read(file)));
  // mappingProblem returns its messages directly.
  const csv = read("lib/hosts/propertyImportCsv.ts");
  const mapping = csv.slice(csv.indexOf("export function mappingProblem"), csv.indexOf("export function ignoredColumns"));
  for (const match of mapping.matchAll(/\x60([^\x60]*)\x60/g)) messages.push(sample(match[1]));

  for (const expected of ["Import not found.", "There are no rows ready to import.", "Use a whole number, for example 2"]) {
    assert.ok(messages.includes(expected), `the source scan found "${expected}"`);
  }
  assertTranslated(messages, "Import messages");
  // The import routes pass these session errors to the page.
  assertTranslated(["Not signed in", "Your session has expired. Please sign in again.", "This action requires the 'host' role"], "Session errors");
});

const lookups = {
  amenities: [{ id: "0b9d2a52-35f3-4d0a-9a4e-0f9d7e1e6a01", name: "Wi-Fi", slug: "wifi" }],
  policies: [{ id: "0b9d2a52-35f3-4d0a-9a4e-0f9d7e1e6a03", name: "Flexible" }],
};
const valid = { name: "Flat 1", city: "Leeds", maxGuests: "2", bedrooms: "1", bathrooms: "1", nightlyPrice: "99" };

function rowMessages(values: Record<string, string>, unexpectedCells = false) {
  const result = validateRow(values, lookups, unexpectedCells);
  assert.equal(result.ok, false);
  return result.ok ? [] : result.errors.map((error) => error.message);
}

const csvError = (text: string) => {
  try { parseCsv(text); } catch (error) { if (error instanceof CsvFormatError) return error.message; throw error; }
  assert.fail(`expected a CSV error for ${JSON.stringify(text.slice(0, 40))}`);
};

test("messages produced by real CSV, mapping and row checks are translated, keeping their values", () => {
  const long = (length: number) => "x".repeat(length);
  const required = Object.fromEntries(IMPORT_FIELDS.filter((field) => field.required).map((field) => [field.key, "Same"])) as ColumnMapping;
  const messages = [
    csvError('a,"b"x\n1,2'),
    csvError('a,"b\n1,2'),
    csvError("Zone,zone\n1,2"),
    csvError(""),
    csvError("a\n"),
    csvError(Array.from({ length: IMPORT_MAX_COLUMNS + 1 }, (_, i) => `c${i}`).join(",") + "\n1"),
    csvError("a\n" + "1\n".repeat(IMPORT_MAX_ROWS + 1)),
    csvError("a\u0000\n1"),
    mappingProblem(["x"], {})!,
    mappingProblem(["Same"], { ...required, externalReference: "Missing" })!,
    mappingProblem(["Same"], required)!,
    ...rowMessages({}, true),
    ...rowMessages({
      ...valid, maxGuests: "two", nightlyPrice: "£5", bathrooms: "1.25", latitude: "91", longitude: "200",
      countryCode: "GBR", currency: "PO", checkInTime: "3pm", cancellationPolicy: "Nope",
      amenities: "Wi-Fi, Hot tub", externalReference: long(101),
    }),
    ...rowMessages({
      ...valid, maxGuests: "0", nightlyPrice: "0", minStayNights: "5", maxStayNights: "2", latitude: "50",
      addressLine1: long(201), addressLine2: long(201), postalTown: long(101), county: long(101), postcode: long(13),
      checkOutTime: "25:00",
    }),
    ...rowMessages({ ...valid, name: long(201), minStayNights: "0", maxStayNights: "400" }),
  ];
  for (const expected of ["Must accommodate at least 1 guest", "Unknown amenities: Hot tub", 'Choose a column for "Property name".']) {
    assert.ok(messages.includes(expected), `validation produced "${expected}"`);
  }
  assertTranslated(messages, "Validation messages");

  for (const locale of LOCALES) {
    const t = hostDictionary(locale);
    assert.match(t("Unknown amenities: Hot tub"), /Hot tub/, `${locale} keeps the amenity names from the file`);
    assert.match(t('The column heading "Zone" appears more than once.'), /Zone/, `${locale} keeps the column heading`);
    assert.match(t("Row 7 has already been imported."), /\b7\b/, `${locale} keeps the row number`);
    assert.match(t("The file has 600 rows. Import at most 500 at a time."), /600[\s\S]*500/, `${locale} keeps both numbers in order`);
    // A field label inside a message is shown as the translated label.
    assert.ok(t('Choose a column for "Property name".').includes(t("Property name")), `${locale} translates the field label`);
    assert.notEqual(t("Property name"), "Property name");
  }
});

test("the recent-imports count agrees with one property and with several, in every locale", () => {
  const expected: Record<string, [string, string, string]> = {
    en: ["Imported: 1 of 10", "Imported: 3 of 10", "Imported: 0 of 10"],
    de: ["1 von 10 Unterkünften importiert", "3 von 10 Unterkünften importiert", "0 von 10 Unterkünften importiert"],
    fr: ["1 hébergement importé sur 10", "3 hébergements importés sur 10", "0 hébergement importé sur 10"],
    es: ["1 alojamiento importado de 10", "3 alojamientos importados de 10", "0 alojamientos importados de 10"],
    it: ["1 alloggio importato su 10", "3 alloggi importati su 10", "0 alloggi importati su 10"],
    nl: ["1 van 10 accommodaties geïmporteerd", "3 van 10 accommodaties geïmporteerd", "0 van 10 accommodaties geïmporteerd"],
  };
  assert.deepEqual(Object.keys(expected).sort(), [...SUPPORTED_LOCALES].sort(), "every supported page locale is checked");
  for (const locale of SUPPORTED_LOCALES) {
    const t = hostDictionary(locale);
    assert.deepEqual([t("Imported: 1 of 10"), t("Imported: 3 of 10"), t("Imported: 0 of 10")], expected[locale], locale);
    // The imported count comes before the total, including when both are the same size or larger.
    assert.match(t("Imported: 1 of 1"), /^\D*1\D+1\D*$/, `${locale}: 1 of 1`);
    assert.match(t("Imported: 12 of 500"), /^\D*12\D+500\D*$/, `${locale} keeps the imported count before the total`);
    assert.match(t("Imported: 500 of 500"), /^\D*500\D+500\D*$/, `${locale}: 500 of 500`);
  }
});

test("blank column headings never produce a heading message with an empty value", () => {
  // Blank and space-only headings are not compared, so several of them are not a duplicate.
  assert.deepEqual(parseCsv("Name,, \n1,2,3").headers, ["Name", "", ""]);
  // A file whose headings are all blank gets its own message instead.
  assert.equal(csvError(",\n1,2"), "The first row must contain column headings.");
  // A blank heading cannot be chosen, so it is never reported as chosen twice.
  const blank = Object.fromEntries(IMPORT_FIELDS.filter((field) => field.required).map((field) => [field.key, ""])) as ColumnMapping;
  assert.equal(mappingProblem(["Name", "", ""], blank), 'The column chosen for "Property name" is not in this file.');
});

test("import translations cover the same keys in every locale and keep every placeholder", () => {
  const english = Object.keys(importTranslations.de).sort();
  const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const locale of LOCALES) {
    assert.deepEqual(Object.keys(importTranslations[locale]).sort(), english, `${locale} has the same import keys as de`);
    assert.deepEqual(Object.keys(importTemplateTranslations[locale]).sort(), [...IMPORT_MESSAGE_TEMPLATES].sort(), `${locale} has every template`);
    for (const source of IMPORT_MESSAGE_TEMPLATES) {
      const translation = importTemplateTranslations[locale][source];
      if (typeof translation !== "string") {
        assert.ok(source.includes("{count}"), `${locale}: ${source} only varies with a count it carries`);
      }
      for (const text of typeof translation === "string" ? [translation] : [translation.one, translation.other]) {
        assert.deepEqual(placeholders(text), placeholders(source), `${locale}: ${source}`);
      }
    }
    for (const [source, translation] of Object.entries(importTranslations[locale])) {
      assert.ok(translation.trim() !== "", `${locale}: ${source} is not blank`);
      for (const number of source.match(/\d+(?:[.:]\d+)?/g) ?? []) {
        assert.ok(translation.includes(number), `${locale}: ${source} keeps ${number}`);
      }
    }
  }
  // Text that is not an import message is unaffected.
  assert.equal(hostDictionary("de")("Email is required"), "Email is required");
  assert.equal(hostDictionary("en")("Ready"), "Ready");
});
