"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { HostNav } from "@/components/HostNav";
import { LOCALE_TAGS } from "@/lib/i18n/config";
import { useHostI18n } from "@/lib/i18n/useHostI18n";
import {
  IMPORT_DEFAULT_CURRENCY, IMPORT_FIELDS, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS,
  ignoredColumns, mappingProblem, parseCsv, suggestMapping,
  type ColumnMapping, type ParsedCsv,
} from "@/lib/hosts/propertyImportCsv";
import type { DuplicateMatch, DuplicateMatchSummary } from "@/lib/hosts/propertyImportDuplicates";

type RowStatus = "ready" | "invalid" | "duplicate" | "imported" | "failed";
type ImportRow = {
  rowNumber: number; externalReference: string | null; sourceValues: Record<string, string>;
  propertyInput: Record<string, string | number | null> | null;
  status: RowStatus; errors: { field: string | null; message: string }[];
  duplicateMatches: DuplicateMatchSummary | null; duplicateFingerprint: string | null;
  duplicateApproved: boolean; propertyId: string | null;
};
type ImportSummary = {
  id: string; fileName: string; status: "previewed" | "importing" | "completed"; totalRows: number;
  ignoredColumns: string[]; createdAt: string;
  counts: Record<RowStatus | "pending", number>;
};
type ImportBatch = ImportSummary & { rows: ImportRow[] };
type Access = "checking" | "unauthenticated" | "forbidden" | "error" | "ready";

const STATUS_LABELS: Record<RowStatus, string> = {
  ready: "Ready", invalid: "Needs correction", duplicate: "Possible duplicate",
  imported: "Imported as draft", failed: "Failed",
};
const BATCH_LABELS = { previewed: "Preview — nothing imported yet", importing: "Import not finished", completed: "Import finished" };
// Shown in their own preview columns; every other supplied value is under "All values".
const SUMMARY_FIELDS = new Set<string>([
  "externalReference", "name", "propertyType", "addressLine1", "addressLine2", "district", "city", "postalTown",
  "county", "postcode", "countryCode", "maxGuests", "bedrooms", "bathrooms", "nightlyPrice", "cleaningFee", "currency",
]);
const FIELD_LABELS = new Map<string, string>(IMPORT_FIELDS.map((field) => [field.key, field.label]));
const TEMPLATE = IMPORT_FIELDS.map((field) => field.label).join(",") + "\r\n";

class RequestError extends Error {}

async function call(path: string, body?: unknown) {
  const response = await fetch(`/api/host/property-imports${path}`, {
    credentials: "include", cache: "no-store",
    ...(body === undefined ? {} : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }),
  });
  const data = await response.json().catch(() => null);
  if (!data?.success) throw new RequestError(data?.error?.message ?? "Unable to process the import. It is safe to try again.");
  return data;
}

export default function ImportPropertiesPage() {
  const { ht, locale } = useHostI18n();
  const [access, setAccess] = useState<Access>("checking");
  const [recent, setRecent] = useState<ImportSummary[]>([]);
  const [fileName, setFileName] = useState("");
  const [csv, setCsv] = useState("");
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [batch, setBatch] = useState<ImportBatch | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // A repeated request for unchanged input reuses its ID, so a lost response
  // never leaves a second preview behind.
  const previewRequest = useRef<{ key: string; id: string } | null>(null);

  const loadRecent = useCallback(async () => {
    const response = await fetch("/api/host/property-imports", { credentials: "include", cache: "no-store" });
    if (response.status === 401) return setAccess("unauthenticated");
    if (response.status === 403) return setAccess("forbidden");
    const data = await response.json();
    if (!data.success) return setAccess("error");
    setRecent(data.imports);
    setAccess("ready");
  }, []);

  const showBatch = useCallback((next: ImportBatch | null) => {
    setBatch(next);
    window.history.replaceState(null, "", next ? `?batch=${next.id}` : window.location.pathname);
  }, []);

  const openBatch = useCallback(async (id: string) => {
    setError("");
    try { showBatch((await call(`/${encodeURIComponent(id)}`)).import); }
    catch (failure) { setError((failure as Error).message); }
  }, [showBatch]);

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("batch");
    loadRecent().catch(() => setAccess("error"));
    if (id) void openBatch(id);
  }, [loadRecent, openBatch]);

  async function chooseFile(file: File | undefined) {
    setError("");
    setParsed(null);
    if (!file) return;
    try {
      if (file.size > IMPORT_MAX_BYTES) throw new RequestError("The file is larger than 1 MB.");
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()); }
      catch { throw new RequestError("The file is not valid text. Save it as CSV UTF-8 and try again."); }
      const next = parseCsv(text);
      setFileName(file.name.slice(0, 255));
      setCsv(text);
      setMapping(suggestMapping(next.headers));
      setParsed(next);
    } catch (failure) {
      setError((failure as Error).message);
    }
  }

  async function preview() {
    setBusy(true);
    setError("");
    try {
      const key = JSON.stringify([fileName, csv, mapping]);
      if (previewRequest.current?.key !== key) previewRequest.current = { key, id: crypto.randomUUID() };
      const data = await call("", { clientRequestId: previewRequest.current.id, fileName, csv, mapping });
      showBatch(data.import);
    } catch (failure) {
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function refresh(id: string): Promise<ImportBatch | null> {
    try {
      const current: ImportBatch = (await call(`/${id}`)).import;
      setBatch(current);
      return current;
    } catch {
      return null;
    }
  }

  async function runImport(retryFailed: boolean) {
    if (!batch) return;
    setBusy(true);
    setError("");
    try {
      let body: Record<string, unknown> = { confirm: true, retryFailed };
      let previous = Infinity;
      for (;;) {
        const next: ImportBatch = (await call(`/${batch.id}/import`, body)).import;
        setBatch(next);
        if (next.status !== "importing" || next.counts.pending === 0 || next.counts.pending >= previous) break;
        previous = next.counts.pending;
        body = { confirm: true };
      }
    } catch (failure) {
      // The response may have been lost after the work was done, so show what
      // the server actually recorded.
      const current = await refresh(batch.id);
      const finished = !retryFailed && current?.status === "completed" && current.counts.pending === 0;
      if (!finished) setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function review(approve: ImportRow[], withdraw: ImportRow[]) {
    if (!batch) return;
    setBusy(true);
    setError("");
    try {
      const data = await call(`/${batch.id}/approvals`, {
        approve: approve.map((row) => ({ rowNumber: row.rowNumber, fingerprint: row.duplicateFingerprint })),
        withdraw: withdraw.map((row) => row.rowNumber),
      });
      setBatch(data.import);
    } catch (failure) {
      await refresh(batch.id);
      setError((failure as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function startOver() {
    previewRequest.current = null;
    setParsed(null);
    setCsv("");
    setError("");
    showBatch(null);
    loadRecent().catch(() => undefined);
  }

  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob(["﻿" + TEMPLATE], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "host-property-import-template.csv";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const problem = parsed ? mappingProblem(parsed.headers, mapping) : null;
  const ignored = parsed ? ignoredColumns(parsed.headers, mapping) : [];
  const pending = batch?.counts.pending ?? 0;
  const reviewable = batch?.rows.filter((row) =>
    row.duplicateFingerprint !== null && (row.status === "duplicate" || row.status === "failed")) ?? [];
  const unapproved = reviewable.filter((row) => row.status === "duplicate" && !row.duplicateApproved);
  const approvedRows = reviewable.filter((row) => row.duplicateApproved);
  const defaultedCurrency = batch?.rows.filter((row) => !row.sourceValues.currency).length ?? 0;

  // Validated values where the row is valid, otherwise exactly what the file said.
  const value = (row: ImportRow, field: string) => row.propertyInput?.[field] ?? row.sourceValues[field] ?? null;
  // Validated amounts are numbers; an invalid row keeps the file's own text.
  const amount = (raw: string | number | null) => typeof raw === "number" ? raw.toFixed(2) : raw;
  const addressLines = (get: (field: string) => unknown) =>
    ["addressLine1", "addressLine2", "district", "city", "postalTown", "county", "postcode", "countryCode"]
      .map(get).filter(Boolean).join(", ") || "—";

  function matchNote(match: DuplicateMatch) {
    return (
      <div key={match.key}>
        {ht(match.reason === "external_reference" ? "Same reference as" : "Same name and location as")}{" "}
        {match.propertyId
          ? <a href={`/host/properties/${match.propertyId}`}>{match.name}</a>
          : <span>{ht("row")} {match.rowNumber}</span>}
        <div className="muted">
          {[match.name, match.addressLine1, match.addressLine2, match.city, match.postcode].filter(Boolean).join(", ")}
          {match.externalReference ? ` · ${match.externalReference}` : ""}
        </div>
        {match.referencesDiffer && <div className="muted">{ht("The references are different, so this may be a separate unit. Please check.")}</div>}
      </div>
    );
  }

  function rowNote(row: ImportRow) {
    const matches = row.duplicateMatches;
    return (
      <>
        {row.errors.map((item, index) => (
          <div key={index}>{item.field ? `${ht(FIELD_LABELS.get(item.field) ?? item.field)}: ` : ""}{ht(item.message)}</div>
        ))}
        {row.status !== "imported" && matches && (
          <>
            {matches.items.map(matchNote)}
            {matches.total > matches.items.length && <div className="muted">+ {matches.total - matches.items.length} {ht("more possible duplicates")}</div>}
          </>
        )}
        {row.propertyId && <a href={`/host/properties/${row.propertyId}`}>{ht("Open draft")}</a>}
      </>
    );
  }

  return (
    <div className="page-root">
      <link
        rel="stylesheet"
        href="https://fonts.googleapis.com/css2?family=Fraunces:ital,wght@0,400;0,500;1,400;1,500&family=Space+Grotesk:wght@400;500&display=swap"
      />
      <style>{`
        .page-root {
          --font-display: 'Fraunces', Georgia, serif;
          --font-body: 'Space Grotesk', system-ui, sans-serif;
          --ink: #14120E; --graphite: #1F1B15; --stone: #2A251C;
          --ivory: #F2ECDE; --warm-grey: #A79E8C; --brass: #C9974B; --error: #E0796B;
          font-family: var(--font-body), system-ui, sans-serif;
          background: var(--ink); color: var(--ivory); min-height: 100vh;
        }
        .page-root * { box-sizing: border-box; }
        .page-root a { color: var(--brass); }
        .display { font-family: var(--font-display), Georgia, serif; }
        .top-link { padding: 24px 28px 0; }
        .top-link a { color: var(--warm-grey); font-size: 13px; text-decoration: none; }
        .header { max-width: 1080px; margin: 0 auto; padding: 8px 28px 20px; }
        .header h1 { font-size: 26px; font-weight: 400; }
        .wrap { max-width: 1080px; margin: 0 auto; padding: 28px 28px 80px; }
        .card { background: var(--graphite); border: 1px solid var(--stone); border-radius: 8px; padding: 20px; margin-bottom: 20px; }
        .card h2 { font-size: 18px; font-weight: 400; margin: 0 0 12px; }
        .muted { color: var(--warm-grey); font-size: 13px; line-height: 1.5; }
        .error-box { background: rgba(224,121,107,0.12); border: 1px solid var(--error); color: var(--error); padding: 14px 18px; border-radius: 6px; margin-bottom: 20px; }
        .state-block { max-width: 1080px; margin: 60px auto; padding: 0 28px; text-align: center; color: var(--warm-grey); }
        .btn-primary { background: var(--brass); color: var(--ink); border: none; padding: 12px 22px; border-radius: 4px; font-family: var(--font-body); font-size: 14px; font-weight: 500; cursor: pointer; text-decoration: none; display: inline-block; }
        .page-root a.btn-primary { color: var(--ink); }
        .btn-secondary { background: transparent; color: var(--ivory); border: 1px solid var(--stone); padding: 12px 22px; border-radius: 4px; font-family: var(--font-body); font-size: 14px; cursor: pointer; }
        .page-root button:disabled { opacity: 0.5; cursor: not-allowed; }
        .btn-small { padding: 6px 12px; font-size: 12px; margin-top: 8px; }
        .extra { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 320px; }
        .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 16px; }
        .mapping { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 20px; margin-top: 16px; }
        .mapping label { display: block; font-size: 13px; margin-bottom: 4px; }
        .mapping select { width: 100%; padding: 10px; background: var(--ink); color: var(--ivory); border: 1px solid var(--stone); border-radius: 4px; }
        .counts { display: flex; flex-wrap: wrap; gap: 8px 20px; font-size: 14px; margin: 12px 0; }
        .table-scroll { overflow-x: auto; }
        table { width: 100%; border-collapse: collapse; font-size: 13px; }
        th, td { text-align: left; vertical-align: top; padding: 10px 12px 10px 0; border-bottom: 1px solid var(--stone); }
        th { color: var(--warm-grey); font-weight: 400; }
        .status-invalid, .status-failed { color: var(--error); }
        .status-imported, .status-duplicate { color: var(--brass); }
        .recent { display: flex; justify-content: space-between; gap: 12px; flex-wrap: wrap; width: 100%; background: none; border: none; border-top: 1px solid var(--stone); color: inherit; font: inherit; font-size: 13px; padding: 12px 0; cursor: pointer; text-align: left; }
        @media (max-width: 600px) { .mapping { grid-template-columns: 1fr; } .wrap { padding: 20px 16px 60px; } }
      `}</style>

      <div className="top-link"><a href="/host/properties">← {ht("Properties")}</a></div>

      {access === "checking" && <div className="state-block">{ht("Loading…")}</div>}
      {access === "unauthenticated" && (
        <div className="state-block">
          <p style={{ marginBottom: 16 }}>{ht("Sign in to your host account.")}</p>
          <a href={`/login?returnTo=${encodeURIComponent("/host/properties/import")}`} className="btn-primary">{ht("Sign in")}</a>
        </div>
      )}
      {access === "forbidden" && <div className="state-block">{ht("This account doesn't have host access.")}</div>}
      {access === "error" && (
        <div className="state-block">
          <p>{ht("Something went wrong loading your imports. Please try again shortly.")}</p>
          <button type="button" className="btn-primary" onClick={() => { loadRecent().catch(() => setAccess("error")); }}>{ht("Try again")}</button>
        </div>
      )}

      {access === "ready" && (
        <>
          <div className="header"><h1 className="display">{ht("Import properties")}</h1></div>
          <HostNav active="properties" />
          <div className="wrap">
            {error && <div className="error-box" role="alert">{ht(error)}</div>}

            {!batch && (
              <>
                <section className="card">
                  <h2 className="display">1. {ht("Choose a CSV file")}</h2>
                  <p className="muted">
                    {ht("Up to")} {IMPORT_MAX_ROWS} {ht("properties and 1 MB per file. Every property is created as a draft. Nothing is published.")}
                  </p>
                  <input
                    type="file" accept=".csv,text/csv" aria-label={ht("Choose a CSV file")} disabled={busy}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      // Browsers fire no change event when the same file is chosen again, so a
                      // corrected file saved under the same name would otherwise never be re-read.
                      event.target.value = "";
                      void chooseFile(file);
                    }}
                  />
                  <div className="actions">
                    <button type="button" className="btn-secondary" onClick={downloadTemplate}>{ht("Download template")}</button>
                  </div>
                </section>

                {parsed && (
                  <section className="card">
                    <h2 className="display">2. {ht("Match your columns")}</h2>
                    <p className="muted">{fileName} · {parsed.records.length} {ht("rows")}</p>
                    <div className="mapping">
                      {IMPORT_FIELDS.map((field) => {
                        const header = mapping[field.key];
                        const sample = header ? parsed.records[0].cells[parsed.headers.indexOf(header)]?.trim() : "";
                        return (
                          <div key={field.key}>
                            <label htmlFor={`map-${field.key}`}>{ht(field.label)}{field.required ? " *" : ""}</label>
                            <select
                              id={`map-${field.key}`} value={header ?? ""} disabled={busy} required={field.required}
                              onChange={(event) => {
                                const next = { ...mapping };
                                if (event.target.value) next[field.key] = event.target.value;
                                else delete next[field.key];
                                setMapping(next);
                              }}
                            >
                              <option value="">{ht("Not in this file")}</option>
                              {parsed.headers.filter(Boolean).map((option) => <option key={option} value={option}>{option}</option>)}
                            </select>
                            {sample && <div className="muted">{ht("Example")}: {sample.slice(0, 80)}</div>}
                          </div>
                        );
                      })}
                    </div>
                    {ignored.length > 0 && <p className="muted">{ht("Columns that will be ignored")}: {ignored.join(", ")}</p>}
                    {!mapping.currency && (
                      <p className="muted">{ht("No currency column is selected. Every price will be imported in")} {IMPORT_DEFAULT_CURRENCY}.</p>
                    )}
                    {problem && <p className="muted" role="status">{ht(problem)}</p>}
                    <div className="actions">
                      <button type="button" className="btn-primary" disabled={busy || Boolean(problem)} onClick={() => { void preview(); }}>
                        {busy ? ht("Checking…") : ht("Check and preview")}
                      </button>
                    </div>
                  </section>
                )}

                {recent.length > 0 && (
                  <section className="card">
                    <h2 className="display">{ht("Recent imports")}</h2>
                    {recent.map((item) => (
                      <button key={item.id} type="button" className="recent" onClick={() => { void openBatch(item.id); }}>
                        <span>{item.fileName}</span>
                        <span className="muted">
                          {/* The page's language, with the same date-and-time detail and the browser's time zone. */}
                          {new Date(item.createdAt).toLocaleString(LOCALE_TAGS[locale])} · {ht(BATCH_LABELS[item.status])}
                          {" · "}{ht(`Imported: ${item.counts.imported} of ${item.totalRows}`)}
                        </span>
                      </button>
                    ))}
                  </section>
                )}
              </>
            )}

            {batch && (
              <section className="card">
                <h2 className="display">{batch.fileName}</h2>
                <p className="muted" role="status">{busy ? ht("Working…")
                  : batch.status === "completed" && pending > 0 ? ht("Import finished. Newly approved rows are waiting to be imported.")
                  : ht(BATCH_LABELS[batch.status])}</p>
                <div className="counts">
                  {(Object.keys(STATUS_LABELS) as RowStatus[]).map((status) => (
                    <span key={status} className={`status-${status}`}>{ht(STATUS_LABELS[status])}: {batch.counts[status]}</span>
                  ))}
                </div>
                {batch.ignoredColumns.length > 0 && <p className="muted">{ht("Columns that will be ignored")}: {batch.ignoredColumns.join(", ")}</p>}
                {defaultedCurrency > 0 && (
                  <p className="muted">{defaultedCurrency} {ht(defaultedCurrency === 1 ? "row has no currency and uses the default" : "rows have no currency and use the default")} {IMPORT_DEFAULT_CURRENCY}.</p>
                )}
                <p className="muted">{ht("If left blank: cleaning fee 0, minimum stay 1 night, maximum stay 365 nights, check-in 15:00, check-out 11:00.")}</p>
                {batch.counts.duplicate > 0 && (
                  <p className="muted">{ht("Possible duplicates are skipped unless you approve them. An approved row creates a new draft and never changes an existing property.")}</p>
                )}
                {batch.counts.invalid > 0 && <p className="muted">{ht("Correct rows with errors in your file, then upload it again. Rows already imported will be recognised as duplicates.")}</p>}

                <div className="actions">
                  {(pending > 0 || batch.status === "importing") && (
                    <button type="button" className="btn-primary" disabled={busy} onClick={() => { void runImport(false); }}>
                      {pending === 0 ? ht("Finish import")
                        : `${ht(batch.status === "importing" ? "Continue import" : "Import as drafts")} (${pending})`}
                    </button>
                  )}
                  {batch.counts.failed > 0 && (
                    <button type="button" className="btn-secondary" disabled={busy} onClick={() => { void runImport(true); }}>{ht("Retry failed rows")}</button>
                  )}
                  {unapproved.length > 0 && (
                    <button type="button" className="btn-secondary" disabled={busy} onClick={() => { void review(unapproved, []); }}>
                      {ht("Approve all duplicates")} ({unapproved.length})
                    </button>
                  )}
                  {approvedRows.length > 0 && (
                    <button type="button" className="btn-secondary" disabled={busy} onClick={() => { void review([], approvedRows); }}>
                      {ht("Withdraw all approvals")} ({approvedRows.length})
                    </button>
                  )}
                  <button type="button" className="btn-secondary" disabled={busy} onClick={startOver}>{ht("Start another import")}</button>
                </div>

                <div className="table-scroll" style={{ marginTop: 20 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>{ht("Row")}</th><th>{ht("Property")}</th><th>{ht("Address")}</th><th>{ht("Nightly price")}</th>
                        <th>{ht("Max guests")}</th><th>{ht("Bedrooms")}</th><th>{ht("Bathrooms")}</th><th>{ht("Status")}</th><th>{ht("Details")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batch.rows.map((row) => {
                        const extra = IMPORT_FIELDS.filter((field) => !SUMMARY_FIELDS.has(field.key) && row.sourceValues[field.key]);
                        return (
                          <tr key={row.rowNumber}>
                            <td>{row.rowNumber}</td>
                            <td>
                              {value(row, "name") ?? "—"}
                              {value(row, "propertyType") && <div className="muted">{ht(String(value(row, "propertyType")))}</div>}
                              {row.externalReference && <div className="muted">{row.externalReference}</div>}
                            </td>
                            <td>{addressLines((field) => value(row, field))}</td>
                            <td>
                              {amount(value(row, "nightlyPrice")) ?? "—"} {value(row, "currency") ?? IMPORT_DEFAULT_CURRENCY}
                              {!row.sourceValues.currency && <div className="muted">{ht("Default currency")}</div>}
                              <div className="muted">{ht("Cleaning fee")}: {amount(value(row, "cleaningFee") ?? 0)}</div>
                            </td>
                            <td>{value(row, "maxGuests") ?? "—"}</td>
                            <td>{value(row, "bedrooms") ?? "—"}</td>
                            <td>{value(row, "bathrooms") ?? "—"}</td>
                            <td className={`status-${row.status}`}>
                              {ht(STATUS_LABELS[row.status])}
                              {row.duplicateApproved && row.status !== "imported" && <div className="muted">{ht("Approved to import")}</div>}
                            </td>
                            <td>
                              {rowNote(row)}
                              {reviewable.includes(row) && (
                                <button type="button" className="btn-secondary btn-small" disabled={busy}
                                  onClick={() => { void (row.duplicateApproved ? review([], [row]) : review([row], [])); }}>
                                  {ht(row.duplicateApproved ? "Withdraw approval" : "Approve as a new property")}
                                </button>
                              )}
                              {extra.length > 0 && (
                                <details>
                                  <summary>{ht("All values")}</summary>
                                  {extra.map((field) => <div key={field.key} className="extra">{ht(field.label)}: {row.sourceValues[field.key]}</div>)}
                                </details>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            )}
          </div>
        </>
      )}
    </div>
  );
}
