import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import * as importCsv from "./propertyImportCsv";
import * as i18nConfig from "../i18n/config";
import { hostDictionary } from "../i18n/hostMessages";

const require = createRequire(import.meta.url);
const React = require("react");
const { JSDOM } = require("jsdom");
const ts = require("typescript");

const row = (rowNumber: number, status: string, extra = {}) => ({
  rowNumber, externalReference: null, sourceValues: { name: `P${rowNumber}`, city: "Leeds" }, status, errors: [],
  propertyInput: status === "invalid" ? null : {
    name: `P${rowNumber}`, city: "Leeds", addressLine1: "10 High St", postcode: "LS1 1AA", nightlyPrice: 123.5,
    currency: "GBP", maxGuests: 4, bedrooms: 2, bathrooms: 1.5,
  },
  duplicateMatches: null, duplicateFingerprint: null, duplicateApproved: false, propertyId: null, ...extra,
});
const batch = (status: string, rows: any[], pending: number) => ({
  id: "b1", fileName: "p.csv", status, totalRows: rows.length, ignoredColumns: [], createdAt: "2026-11-30T00:00:00Z", rows,
  counts: {
    ...Object.fromEntries(["ready", "invalid", "duplicate", "imported", "failed"].map((key) => [key, rows.filter((r) => r.status === key).length])),
    pending,
  },
});

type HostI18n = { ht: (text: string) => string; locale: string };

/** Renders the real page with a stubbed API and the given page language. */
async function mountPage(fetchStub: (url: string, options: any) => Promise<unknown>, i18n: HostI18n) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost:3000/host/properties/import" });
  const originals = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  // Loaded after the DOM exists so React attaches change events correctly.
  const { createRoot } = require("react-dom/client");
  const compiled = ts.transpileModule(fs.readFileSync("app/host/properties/import/page.tsx", "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const page = { exports: {} as any };
  vm.runInNewContext(compiled, {
    module: page, exports: page.exports, window: dom.window, document: dom.window.document, fetch: fetchStub,
    URLSearchParams, TextDecoder, crypto: globalThis.crypto,
    require(name: string) {
      if (name === "react" || name === "react/jsx-runtime") return require(name);
      if (name === "@/components/HostNav") return { HostNav: () => null };
      if (name === "@/lib/i18n/useHostI18n") return { useHostI18n: () => i18n };
      if (name === "@/lib/i18n/config") return i18nConfig;
      if (name === "@/lib/hosts/propertyImportCsv") return importCsv;
      throw new Error("Unexpected import: " + name);
    },
  });

  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  const flush = () => React.act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); });
  const cleanup = async () => {
    await React.act(async () => root.unmount());
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as any)[name];
    }
    dom.window.close();
  };
  try {
    await React.act(async () => root.render(React.createElement(page.exports.default)));
    await flush();
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { dom, container, flush, cleanup };
}

test("import page: map, preview, then import only on an explicit click", async () => {
  const posts: { url: string; body: any }[] = [];
  let failPreview = true;
  const rows = (approved: boolean) => [
    row(2, "ready"),
    row(3, "duplicate", {
      duplicateApproved: approved, duplicateFingerprint: "f".repeat(64),
      duplicateMatches: { total: 1, items: [{ key: "row:2", propertyId: null, rowNumber: 2, name: "P2", city: "Leeds", reason: "name_and_location", referencesDiffer: true }] },
    }),
    row(4, "invalid", { errors: [{ field: "nightlyPrice", message: "Bad price" }] }),
  ];
  const preview = batch("previewed", rows(false), 1);
  let loseFinalResponse = true;
  let recorded: any = preview;
  const fetchStub = async (url: string, options: any) => {
    let data: any = { success: true, imports: [] };
    if (options.method === "POST") {
      const body = JSON.parse(options.body);
      posts.push({ url, body });
      if (url.endsWith("/approvals")) {
        const approved = body.approve.length > 0;
        recorded = batch("previewed", rows(approved), approved ? 2 : 1);
        data = { success: true, import: recorded };
      } else if (!url.endsWith("/import")) {
        if (failPreview) { failPreview = false; throw new TypeError("network"); }
        data = { success: true, import: preview };
      } else {
        if (posts.filter((p) => p.url.endsWith("/import")).length === 1) recorded = batch("importing", rows(true), 1);
        else {
          const withCurrency = { sourceValues: { name: "P", city: "Leeds", currency: "GBP" } };
          recorded = batch("completed", [
            row(2, "imported", { propertyId: "x", ...withCurrency }), { ...rows(true)[1], ...withCurrency }, rows(true)[2],
          ], 0);
          if (loseFinalResponse) { loseFinalResponse = false; throw new TypeError("network"); }
        }
        data = { success: true, import: recorded };
      }
    } else if (url.endsWith("/b1")) data = { success: true, import: recorded };
    return { status: 200, json: async () => data };
  };

  const { dom, container, flush, cleanup } = await mountPage(fetchStub, { ht: (text) => text, locale: "en" });
  const button = (text: string) => [...container.querySelectorAll("button")].find((b: any) => b.textContent.includes(text)) as any;
  const click = async (element: any) => { await React.act(async () => element.click()); await flush(); };

  try {
    const input = container.querySelector("input[type=file]") as any;
    // jsdom cannot reproduce a browser suppressing the change event for an unchanged
    // selection, so check the mechanism that prevents it: the selection is cleared.
    // As in a browser, clearing the value empties the files list, so the page must
    // capture the chosen File before clearing; the File itself stays readable.
    let selected: any[] = [];
    let cleared = 0;
    Object.defineProperty(input, "files", { configurable: true, get: () => selected });
    Object.defineProperty(input, "value", {
      configurable: true, get: () => "",
      set: (next: string) => { if (next === "") { cleared++; selected = []; } },
    });
    const choose = async (text: string) => {
      selected = [{ name: "p.csv", size: text.length, arrayBuffer: async () => new TextEncoder().encode(text).buffer }];
      await React.act(async () => input.dispatchEvent(new dom.window.Event("change", { bubbles: true })));
      await flush();
    };

    // The host picks a file with no rows, corrects it, then picks the same file again.
    await choose("Property name,City\n");
    assert.match(container.querySelector("[role=alert]")!.textContent!, /The file has no property rows/);
    assert.equal(cleared, 1, "the selection is cleared so the same file can be chosen again");
    const csv = "Property name,City,Sleeps,Bedrooms,Bathrooms,Nightly price,host_id\nP2,Leeds,2,1,1,100,evil\n";
    await choose(csv);
    assert.equal(cleared, 2);
    assert.equal(container.querySelector("[role=alert]"), null, "the corrected file replaces the earlier error");
    assert.match(container.textContent!, /p\.csv · 1 rows/);
    assert.match(container.textContent!, /Columns that will be ignored: host_id/);
    assert.match(container.textContent!, /No currency column is selected\. Every price will be imported in GBP/);

    await click(button("Check and preview"));
    assert.match(container.querySelector("[role=alert]")!.textContent!, /network/);
    await click(button("Check and preview"));
    assert.equal(posts.length, 2);
    assert.equal(posts[0].body.clientRequestId, posts[1].body.clientRequestId, "a retried preview reuses its request ID");
    assert.deepEqual(Object.keys(posts[1].body).sort(), ["clientRequestId", "csv", "fileName", "mapping"]);
    assert.match(container.textContent!, /Nightly price: Bad price/);
    assert.match(container.textContent!, /Same name and location as row 2/);
    assert.ok(button("Import as drafts").textContent.includes("(1)"));

    for (const expected of ["10 High St, Leeds, LS1 1AA", "123.50 GBP", "Cleaning fee: 0.00", "Default currency",
      "3 rows have no currency and use the default GBP.", "The references are different"]) {
      assert.ok(container.textContent!.includes(expected), expected);
    }
    assert.deepEqual([...container.querySelectorAll("tbody tr")[0].querySelectorAll("td")].slice(4, 7).map((cell: any) => cell.textContent), ["4", "2", "1.5"]);

    await click(button("Approve as a new property"));
    assert.deepEqual(posts.at(-1)!.body, { approve: [{ rowNumber: 3, fingerprint: "f".repeat(64) }], withdraw: [] });
    assert.ok(button("Import as drafts").textContent.includes("(2)"));
    await click(button("Withdraw approval"));
    assert.deepEqual(posts.at(-1)!.body, { approve: [], withdraw: [3] });
    assert.ok(button("Import as drafts").textContent.includes("(1)"));
    await click(button("Approve as a new property"));
    assert.ok(posts.every((post) => !post.url.endsWith("/import")), "nothing is imported before the explicit click");

    await click(button("Import as drafts"));
    const sent = posts.filter((post) => post.url.endsWith("/import")).map((post) => post.body);
    assert.deepEqual(sent, [{ confirm: true, retryFailed: false }, { confirm: true }]);
    // The final response was lost; the page shows what the server recorded.
    assert.equal(container.querySelector("[role=alert]"), null);
    assert.match(container.textContent!, /Import finished/);
    assert.ok(container.textContent!.includes("1 row has no currency and uses the default GBP."));
    assert.ok(container.querySelector('a[href="/host/properties/x"]'));
  } finally {
    await cleanup();
  }
});

test("recent imports: a labelled imported count, and dates in the page's language", async () => {
  const createdAt = "2026-11-30T15:45:00Z";
  const recent = { ...batch("completed", [], 0), totalRows: 10, counts: { ...batch("completed", [], 0).counts, imported: 3 } };
  const fetchStub = async () => ({ status: 200, json: async () => ({ success: true, imports: [{ ...recent, createdAt }] }) });
  const shown = async (locale: "en" | "de" | "nl") => {
    const { container, cleanup } = await mountPage(fetchStub, { ht: hostDictionary(locale), locale });
    try {
      const entry = container.querySelector("button.recent");
      assert.ok(entry, `${locale}: the recent import is listed`);
      return entry.textContent!;
    } finally {
      await cleanup();
    }
  };

  const english = await shown("en");
  assert.ok(english.includes("Imported: 3 of 10"), english);
  assert.ok(!english.includes("3/10"), "the bare count is gone");
  assert.ok((await shown("de")).includes("3 von 10 Unterkünften importiert"));

  // Each language's own full date and time (the default detail, in the local time
  // zone), so the result depends on the page's language, not the browser's.
  const dates = new Map<string, string>();
  for (const locale of ["en", "de", "nl"] as const) {
    const expected = new Date(createdAt).toLocaleString(i18nConfig.LOCALE_TAGS[locale]);
    assert.ok((await shown(locale)).includes(expected), `${locale} shows ${expected}`);
    dates.set(locale, expected);
  }
  assert.equal(new Set(dates.values()).size, 3, "the three languages format the date differently, so the check can tell them apart");
});
