import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import { NextRequest } from "next/server";
import { prepareDisposableConnection, verifyDisposableTestServer } from "../db/disposableTestServer";
import { createDisposableDatabase, createDisposableDatabaseName, dropDisposableDatabase } from "../db/disposableDatabaseName";
import { alreadyApplied, runMigrations } from "../../scripts/migrate";
import { captureSchemaSnapshot, schemaSatisfies } from "../../scripts/schemaSnapshot";

/**
 * Runs only on the disposable test cluster (docs/disposable-test-cluster.md),
 * in a database built from every real migration, created and dropped here.
 */
const MIGRATION = "050_property_import_batches.sql";
const directory = path.resolve("migrations");
const files = fs.readdirSync(directory).filter((file) => file.endsWith(".sql")).sort();
const manifestPath = path.resolve("scripts/migrationSchemaManifest.json");
const databaseName = createDisposableDatabaseName("propertyImports");

let admin: Pool;
let pool: Pool;
let created = false;
let imports: typeof import("./propertyImports");
let listRoute: typeof import("../../app/api/host/property-imports/route");
let batchRoute: typeof import("../../app/api/host/property-imports/[batchId]/route");
let approvalsRoute: typeof import("../../app/api/host/property-imports/[batchId]/approvals/route");
let importRoute: typeof import("../../app/api/host/property-imports/[batchId]/import/route");
let propertiesRoute: typeof import("../../app/api/host/properties/route");
let propertyRoute: typeof import("../../app/api/host/properties/[id]/route");
let hostProperties: typeof import("./hostProperties");
let lock: typeof import("./hostPropertyLock");
let readiness: typeof import("./listingReadiness");
let upgradeLedger: { before: number; outcome: unknown };

/** Set to make a statement fail inside a transaction; return true to fail it. */
let failWhen: ((sql: string, values?: unknown[]) => boolean) | null = null;
let failCommitAfterApplying = false;
/** Set to run something just before a statement inside a transaction. */
let beforeQuery: ((sql: string) => Promise<void>) | null = null;
let session: any = null;

class AuthError extends Error {
  constructor(message: string, public status = 401) { super(message); }
}

before(async () => {
  const connection = prepareDisposableConnection();
  admin = new Pool({ ...connection.poolConfig("host_disposable"), max: 1, connectionTimeoutMillis: 5000 });
  await verifyDisposableTestServer(admin);
  await createDisposableDatabase(admin, "propertyImports", databaseName);
  created = true;
  pool = new Pool({
    ...connection.poolConfig(databaseName), max: 10, connectionTimeoutMillis: 5000,
    options: "-c statement_timeout=30000 -c lock_timeout=10000",
  });

  await runMigrations(pool, directory, files.filter((file) => file < MIGRATION), manifestPath);
  const before = (await alreadyApplied(pool)).size;
  const result = await runMigrations(pool, directory, files, manifestPath);
  upgradeLedger = { before, outcome: result.find((entry) => entry.filename === MIGRATION)?.outcome };
  await pool.query(`INSERT INTO cancellation_policies (name, rules) VALUES ('Flexible', '[]')`);

  mock.module("../db", {
    namedExports: {
      db: pool,
      withTransaction: async (fn: any) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          const result = await fn({
            query: async (sql: string, values?: unknown[]) => {
              await beforeQuery?.(sql);
              if (failWhen?.(sql, values)) throw Object.assign(new Error("injected"), { code: "XX999" });
              return client.query(sql, values as any[]);
            },
          });
          await client.query("COMMIT");
          if (failCommitAfterApplying && result === undefined) {
            failCommitAfterApplying = false;
            throw new Error("connection lost after commit");
          }
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      },
    },
  });
  mock.module("../auth/session", {
    namedExports: {
      AuthError,
      requireSession: async () => {
        if (!session) throw new AuthError("Not signed in", 401);
        return session;
      },
      requireRole: async (role: string) => {
        if (!session) throw new AuthError("Not signed in", 401);
        if (!session.user.roles.includes(role)) throw new AuthError("Forbidden", 403);
        return session;
      },
    },
  });
  imports = await import("./propertyImports");
  listRoute = await import("../../app/api/host/property-imports/route");
  batchRoute = await import("../../app/api/host/property-imports/[batchId]/route");
  approvalsRoute = await import("../../app/api/host/property-imports/[batchId]/approvals/route");
  importRoute = await import("../../app/api/host/property-imports/[batchId]/import/route");
  propertiesRoute = await import("../../app/api/host/properties/route");
  propertyRoute = await import("../../app/api/host/properties/[id]/route");
  hostProperties = await import("./hostProperties");
  lock = await import("./hostPropertyLock");
  readiness = await import("./listingReadiness");
});

after(async () => {
  if (pool) await pool.end();
  if (created) await dropDisposableDatabase(admin, "propertyImports", databaseName);
  if (admin) await admin.end();
});

async function host() {
  const user = await pool.query(
    `INSERT INTO users (email, password_hash, status) VALUES ($1, 'x', 'active') RETURNING id`,
    [`import-${crypto.randomUUID()}@test.host`]
  );
  const profile = await pool.query(
    `INSERT INTO host_profiles (user_id, payout_account_status) VALUES ($1, 'active') RETURNING id`, [user.rows[0].id]
  );
  return { userId: user.rows[0].id as string, hostId: profile.rows[0].id as string };
}

const mapping = {
  externalReference: "ref", name: "name", city: "city", maxGuests: "guests",
  bedrooms: "bedrooms", bathrooms: "bathrooms", nightlyPrice: "price", amenities: "amenities",
};
const header = "ref,name,city,guests,bedrooms,bathrooms,price,amenities";
const line = (name: string, ref = "", price = "100") => `${ref},${name},Liverpool,2,1,1,${price},wifi`;
const csv = (...lines: string[]) => [header, ...lines].join("\n");
const request = (body: string, extra: Record<string, unknown> = {}) => ({
  clientRequestId: crypto.randomUUID(), fileName: "portfolio.csv", csv: body, mapping, ...extra,
}) as any;
const run = (extra: Record<string, unknown> = {}) => imports.runImportSchema.parse({ confirm: true, ...extra });
const approvals = async (hostId: string, userId: string, id: string, approve: number[], withdraw: number[] = []) => {
  const current = await imports.getImportBatch(hostId, id);
  return imports.updateApprovals(hostId, userId, id, imports.updateApprovalsSchema.parse({
    approve: approve.map((rowNumber) => ({
      rowNumber, fingerprint: current.rows.find((row: any) => row.rowNumber === rowNumber)?.duplicateFingerprint ?? "0".repeat(64),
    })),
    withdraw,
  }));
};
const rowId = async (id: string, rowNumber: number) =>
  (await pool.query(`SELECT id FROM property_import_rows WHERE batch_id = $1 AND row_number = $2`, [id, rowNumber])).rows[0].id as string;
const code = (expected: string) => (error: any) => error.code === expected;
const busy = (error: any) => error.code === "IMPORT_BUSY" && error.status === 409;
/** Repeats the request while it is busy, as a host would. */
async function untilFree<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); } catch (error) {
      if (!busy(error) || attempt === 500) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}
async function importAll(hostId: string, userId: string, id: string) {
  for (;;) {
    const batch = await untilFree(() => imports.runImport(hostId, userId, id, run()));
    if (batch.counts.pending === 0) return batch;
  }
}
/** Holds a host's lock from another connection, as another change would. */
async function holdLock(hostId: string) {
  const client = await pool.connect();
  await client.query("BEGIN");
  assert.equal(await lock.lockHostProperties(client, hostId, 0), true);
  return async () => { await client.query("COMMIT"); client.release(); };
}
async function waitForLockWaiter() {
  for (let attempt = 0; attempt < 500; attempt++) {
    const waiting = await pool.query(
      `SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
       WHERE l.locktype = 'advisory' AND NOT l.granted AND d.datname = current_database()`);
    if (waiting.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("nothing waited for the lock");
}
const manual = (name: string, extra: Record<string, unknown> = {}) => ({
  name, city: "Liverpool", maxGuests: 2, bedrooms: 1, bathrooms: 1, nightlyPrice: 100, currency: "GBP", ...extra,
});
const statuses = (batch: any) => batch.rows.map((row: any) => row.status);
const properties = async (hostId: string) =>
  (await pool.query(`SELECT id, name, status FROM properties WHERE host_id = $1 ORDER BY name`, [hostId])).rows;
const auditActions = async (objectId: string) =>
  (await pool.query(`SELECT action FROM audit_log WHERE object_id = $1 ORDER BY created_at, id`, [objectId])).rows.map((row) => row.action);

test("migration 050 upgrades an existing database, matches its manifest and is registered everywhere", async () => {
  assert.equal(upgradeLedger.before, files.indexOf(MIGRATION));
  assert.equal(upgradeLedger.outcome, "applied");
  const entry = JSON.parse(fs.readFileSync(manifestPath, "utf8"))[MIGRATION];
  const check = schemaSatisfies(await captureSchemaSnapshot(pool), {
    tables: Object.fromEntries(Object.entries(entry.tables).map(([name, columns]) => [name, { name, columns }])),
    constraints: new Map(Object.entries(entry.constraints)), indexes: new Map(Object.entries(entry.indexes)),
    functions: new Map(), triggers: new Map(), extensions: new Set(),
  } as any);
  assert.equal(check.complete, true, check.missing.join(", "));
  for (const script of ["scripts/migrate.ts", "scripts/generateMigrationManifest.ts"]) {
    assert.ok(fs.readFileSync(script, "utf8").includes(`"${MIGRATION}"`), script);
  }
  const rerun = await runMigrations(pool, directory, files, manifestPath);
  assert.ok(rerun.every((result) => result.outcome === "skipped"));
});

test("preview creates no properties; import creates drafts with amenities and an audit trail", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A", "R1"), line("B", "R2", "free"))));
  assert.deepEqual(await properties(hostId), []);
  const preview = await imports.getImportBatch(hostId, id);
  assert.equal(preview.status, "previewed");
  assert.deepEqual(statuses(preview), ["ready", "invalid"]);
  assert.equal(preview.rows[1].errors[0].field, "nightlyPrice");

  const done = await imports.runImport(hostId, userId, id, run());
  assert.equal(done.status, "completed");
  assert.deepEqual(statuses(done), ["imported", "invalid"]);
  const saved = await properties(hostId);
  assert.deepEqual(saved.map((row) => [row.name, row.status]), [["A", "draft"]]);
  assert.equal(saved[0].id, done.rows[0].propertyId);
  const amenities = await pool.query(`SELECT COUNT(*)::int AS n FROM property_amenities WHERE property_id = $1`, [saved[0].id]);
  assert.equal(amenities.rows[0].n, 1);
  assert.deepEqual(await auditActions(id), ["property_import_previewed", "property_import_started", "property_import_completed"]);
  assert.deepEqual(await auditActions(saved[0].id), ["property_imported"]);
});

test("a stored published status can never be imported as published", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  await pool.query(`UPDATE property_import_rows SET property_input = property_input || '{"status":"published"}' WHERE batch_id = $1`, [id]);
  await imports.runImport(hostId, userId, id, run());
  assert.deepEqual((await properties(hostId)).map((row) => row.status), ["draft"]);
});

test("replaying a preview returns the same batch; reusing its ID for another file is refused", async () => {
  const { userId, hostId } = await host();
  const first = request(csv(line("A")));
  const [a, b] = await Promise.all([
    untilFree(() => imports.createImportPreview(hostId, userId, first)),
    untilFree(() => imports.createImportPreview(hostId, userId, first)),
  ]);
  assert.equal(a, b);
  assert.equal(await imports.createImportPreview(hostId, userId, first), a);
  await assert.rejects(
    imports.createImportPreview(hostId, userId, { ...first, csv: csv(line("B")) }),
    (error: any) => error.code === "REQUEST_ID_REUSED" && error.status === 409
  );
  const other = await host();
  assert.notEqual(await imports.createImportPreview(other.hostId, other.userId, first), a);
});

test("repeated and concurrent imports create each property once", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(...Array.from({ length: 8 }, (_, i) => line(`P${i}`)))));
  await Promise.all(Array.from({ length: 4 }, () => importAll(hostId, userId, id)));
  await imports.runImport(hostId, userId, id, run());
  assert.equal((await properties(hostId)).length, 8);
  assert.equal((await auditActions(id)).filter((action) => action === "property_import_completed").length, 1);
});

test("the same file uploaded twice and imported concurrently creates each property once", async () => {
  const { userId, hostId } = await host();
  const body = csv(line("A"), line("B"));
  const ids = await Promise.all([0, 1].map(() => untilFree(() => imports.createImportPreview(hostId, userId, request(body)))));
  assert.notEqual(ids[0], ids[1]);
  await Promise.all(ids.map((id) => importAll(hostId, userId, id)));
  assert.equal((await properties(hostId)).length, 2);
  const all = (await Promise.all(ids.map((id) => imports.getImportBatch(hostId, id)))).flatMap(statuses).sort();
  assert.deepEqual(all, ["duplicate", "duplicate", "imported", "imported"]);
});

test("duplicates are skipped by default and imported only after that row is approved", async () => {
  const { userId, hostId } = await host();
  const first = await imports.createImportPreview(hostId, userId, request(csv(line("A", "R1"))));
  await imports.runImport(hostId, userId, first, run());
  const id = await imports.createImportPreview(hostId, userId,
    request(csv(line("Renamed", "r1"), line("A"), line("C"), line("c"), line("D", "R9", "bad"))));
  const preview = await imports.getImportBatch(hostId, id);
  assert.deepEqual(preview.rows.map((row: any) => [row.status, row.duplicateReason, row.duplicateMatches?.items[0].key ?? null]), [
    ["duplicate", "external_reference", `property:${(await properties(hostId))[0].id}`],
    ["duplicate", "name_and_location", `property:${(await properties(hostId))[0].id}`],
    ["ready", null, null], ["duplicate", "name_and_location", "row:4"], ["invalid", null, null],
  ]);

  await imports.runImport(hostId, userId, id, run());
  assert.deepEqual((await properties(hostId)).map((row) => row.name), ["A", "C"]);
  for (const bad of [6, 99]) await assert.rejects(approvals(hostId, userId, id, [bad]), code("INVALID_ROWS"));
  await assert.rejects(approvals(hostId, userId, id, [4]), code("ROW_ALREADY_IMPORTED"));
  await assert.rejects(imports.updateApprovals(hostId, userId, id,
    { approve: [{ rowNumber: 5, fingerprint: "0".repeat(64) }], withdraw: [] }), code("DUPLICATE_CHANGED"));

  // Row 5 was previewed against row 4, which has since become a property.
  await approvals(hostId, userId, id, [5]);
  await approvals(hostId, userId, id, [5]);
  assert.equal((await properties(hostId)).length, 2, "approval alone imports nothing");
  const done = await imports.runImport(hostId, userId, id, run());
  assert.equal(done.status, "completed");
  assert.equal(done.rows[3].status, "imported");
  assert.equal((await properties(hostId)).length, 3);
  assert.deepEqual(await auditActions(await rowId(id, 5)), ["property_import_duplicate_approved"]);
});

test("approving an in-file duplicate together with its first row needs only one import", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("A"), line("A"))));
  await approvals(hostId, userId, id, [3, 4]);
  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported", "imported", "imported"]);
});

test("an approval can be withdrawn until the row is imported", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("A"))));
  await approvals(hostId, userId, id, [3]);
  await approvals(hostId, userId, id, [], [3]);
  const done = await imports.runImport(hostId, userId, id, run());
  assert.deepEqual(statuses(done), ["imported", "duplicate"]);
  assert.deepEqual(await auditActions(await rowId(id, 3)),
    ["property_import_duplicate_approved", "property_import_duplicate_approval_withdrawn"]);
  await approvals(hostId, userId, id, [3]);
  await imports.runImport(hostId, userId, id, run());
  await assert.rejects(approvals(hostId, userId, id, [], [3]), code("ROW_ALREADY_IMPORTED"));
});

test("withdrawing the last pending approval of a running import completes it", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("A"))));
  await imports.runImport(hostId, userId, id, run());
  await approvals(hostId, userId, id, [3]);
  await pool.query(`UPDATE property_import_batches SET status = 'importing', completed_at = NULL WHERE id = $1`, [id]);
  const done = await approvals(hostId, userId, id, [], [3]);
  assert.equal(done.status, "completed");
  assert.equal((await auditActions(id)).filter((action) => action === "property_import_completed").length, 2);
});

test("an approval does not survive a change to the matched property", async () => {
  const { userId, hostId } = await host();
  const first = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  await imports.runImport(hostId, userId, first, run());
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  await approvals(hostId, userId, id, [2]);
  await pool.query(`UPDATE properties SET postcode = 'L1 1AA' WHERE host_id = $1`, [hostId]);
  const blocked = await imports.runImport(hostId, userId, id, run());
  assert.equal(blocked.status, "completed");
  assert.deepEqual([blocked.rows[0].status, blocked.rows[0].duplicateApproved], ["duplicate", false]);
  assert.equal((await properties(hostId)).length, 1);
  assert.deepEqual(await auditActions(await rowId(id, 2)),
    ["property_import_duplicate_approved", "property_import_duplicate_approval_invalidated"]);
  await approvals(hostId, userId, id, [2]);
  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported"]);
});

test("the same duplicate approved in two batches needs a fresh decision after the first import", async () => {
  const { userId, hostId } = await host();
  const first = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  await imports.runImport(hostId, userId, first, run());
  const ids = [];
  for (let n = 0; n < 2; n++) {
    const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
    await approvals(hostId, userId, id, [2]);
    ids.push(id);
  }
  const results = await Promise.all(ids.map((id) => importAll(hostId, userId, id)));
  assert.deepEqual(results.flatMap(statuses).sort(), ["duplicate", "imported"]);
  assert.equal((await properties(hostId)).length, 2);
});

test("an approval does not survive a change to the row", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("A"))));
  await approvals(hostId, userId, id, [3]);
  await pool.query(`UPDATE property_import_rows SET property_input = property_input || '{"nightlyPrice":1}' WHERE batch_id = $1 AND row_number = 3`, [id]);
  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported", "duplicate"]);
});

test("a likely duplicate with a different reference needs review and never alters the existing property", async () => {
  const { userId, hostId } = await host();
  const first = await imports.createImportPreview(hostId, userId, request(csv(line("A", "OLD-1"))));
  await imports.runImport(hostId, userId, first, run());
  const before = (await pool.query(`SELECT to_jsonb(p) AS value FROM properties p WHERE host_id = $1`, [hostId])).rows[0].value;
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A", "NEW-1", "250"))));
  const preview = await imports.getImportBatch(hostId, id);
  assert.equal(preview.rows[0].status, "duplicate");
  assert.equal(preview.rows[0].duplicateMatches.items[0].referencesDiffer, true);
  await assert.rejects(imports.runImport(hostId, userId, id, run()), code("NOTHING_TO_IMPORT"));
  await approvals(hostId, userId, id, [2]);
  await imports.runImport(hostId, userId, id, run());
  assert.equal((await properties(hostId)).length, 2);
  assert.deepEqual((await pool.query(`SELECT to_jsonb(p) AS value FROM properties p WHERE id = $1`, [before.id])).rows[0].value, before);
});

test("completion commits with the final row and cannot be lost separately", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  let failures = 0;
  failWhen = (sql, values) => sql.includes("INSERT INTO audit_log") && values?.[1] === "property_import_completed" && failures++ === 0;
  let result;
  try { result = await imports.runImport(hostId, userId, id, run()); } finally { failWhen = null; }
  // The row rolled back with its completion, then was recorded as failed.
  assert.deepEqual(statuses(result), ["failed"]);
  assert.equal(result.status, "completed");
  assert.deepEqual(await properties(hostId), []);
  const retried = await imports.runImport(hostId, userId, id, run({ retryFailed: true }));
  assert.deepEqual([retried.status, ...statuses(retried)], ["completed", "imported"]);
  assert.equal((await properties(hostId)).length, 1);
});

test("a batch left importing with nothing pending is completed and audited once", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  await imports.runImport(hostId, userId, id, run());
  await pool.query(`UPDATE property_import_batches SET status = 'importing', completed_at = NULL WHERE id = $1`, [id]);
  await pool.query(`DELETE FROM audit_log WHERE object_id = $1 AND action = 'property_import_completed'`, [id]);
  for (let n = 0; n < 2; n++) assert.equal((await imports.runImport(hostId, userId, id, run())).status, "completed");
  assert.equal((await auditActions(id)).filter((action) => action === "property_import_completed").length, 1);
  assert.equal((await properties(hostId)).length, 1);
});

test("the preview exposes the resolved values and the default currency is imported", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  const { propertyInput } = (await imports.getImportBatch(hostId, id)).rows[0];
  assert.deepEqual(
    [propertyInput.nightlyPrice, propertyInput.currency, propertyInput.maxGuests, propertyInput.bedrooms, propertyInput.bathrooms],
    [100, "GBP", 2, 1, 1]
  );
  await imports.runImport(hostId, userId, id, run());
  const saved = await pool.query(`SELECT currency FROM properties WHERE host_id = $1`, [hostId]);
  assert.equal(saved.rows[0].currency, "GBP");
});

test("a row that becomes a duplicate after preview is caught at import", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  const { createPropertyForHost } = await import("./hostProperties");
  await createPropertyForHost(hostId, { name: "a", city: "LIVERPOOL", maxGuests: 1, bedrooms: 1, bathrooms: 1, nightlyPrice: 1 });
  const done = await imports.runImport(hostId, userId, id, run());
  assert.deepEqual(statuses(done), ["duplicate"]);
  assert.equal((await properties(hostId)).length, 1);
});

test("another host's identical property is not a duplicate", async () => {
  for (const { userId, hostId } of [await host(), await host()]) {
    const id = await imports.createImportPreview(hostId, userId, request(csv(line("Shared", "SAME"))));
    assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported"]);
  }
});

test("a failed row rolls back completely, does not stop others, and succeeds on explicit retry", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("B"), line("C"))));
  let target: string | null = null;
  // Fail after the property insert, at the amenities step, for B only.
  failWhen = (sql, values) => {
    if (sql.includes("INSERT INTO properties")) target = values?.[1] as string;
    return sql.includes("INSERT INTO property_amenities") && target === "B";
  };
  let result;
  try { result = await imports.runImport(hostId, userId, id, run()); } finally { failWhen = null; }
  assert.deepEqual(statuses(result), ["imported", "failed", "imported"]);
  assert.deepEqual((await properties(hostId)).map((row) => row.name), ["A", "C"], "B must not be left behind");

  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported", "failed", "imported"]);
  const retried = await imports.runImport(hostId, userId, id, run({ retryFailed: true }));
  assert.deepEqual(statuses(retried), ["imported", "imported", "imported"]);
  assert.equal(retried.rows[1].attemptCount, 2);
  assert.equal((await properties(hostId)).length, 3);
  assert.deepEqual(await auditActions(await rowId(id, 3)), ["property_import_row_failed"]);
});

test("a connection lost after commit is not recorded as a failure or imported twice", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  let seen = false;
  failWhen = (sql) => {
    if (sql.includes("INSERT INTO properties") && !seen) { seen = true; failCommitAfterApplying = true; }
    return false;
  };
  let result;
  try { result = await imports.runImport(hostId, userId, id, run()); } finally { failWhen = null; failCommitAfterApplying = false; }
  assert.ok(seen);
  assert.deepEqual(statuses(result), ["imported"]);
  assert.equal((await properties(hostId)).length, 1);
});

test("large imports proceed in bounded chunks", async () => {
  const { userId, hostId } = await host();
  const total = imports.IMPORT_CHUNK_SIZE + 5;
  const id = await imports.createImportPreview(hostId, userId, request(csv(...Array.from({ length: total }, (_, i) => line(`P${i}`)))));
  const first = await imports.runImport(hostId, userId, id, run());
  assert.equal(first.status, "importing");
  assert.equal(first.counts.pending, 5);
  const second = await imports.runImport(hostId, userId, id, run());
  assert.equal(second.status, "completed");
  assert.equal((await properties(hostId)).length, total);
});

test("a preview with nothing to import is refused", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A", "", "bad"))));
  await assert.rejects(imports.runImport(hostId, userId, id, run()), (error: any) => error.code === "NOTHING_TO_IMPORT");
});

test("another host cannot read or import a batch", async () => {
  const owner = await host();
  const other = await host();
  const id = await imports.createImportPreview(owner.hostId, owner.userId, request(csv(line("A"))));
  const notFound = (error: any) => error.status === 404;
  await assert.rejects(imports.getImportBatch(other.hostId, id), notFound);
  await assert.rejects(imports.runImport(other.hostId, other.userId, id, run()), notFound);
  assert.deepEqual(await imports.listImportBatches(other.hostId), []);
  assert.deepEqual([...(await properties(owner.hostId)), ...(await properties(other.hostId))], []);
});

const post = (body: unknown) => new NextRequest("http://localhost/api/host/property-imports", { method: "POST", body: JSON.stringify(body) });
const context = (batchId?: string) => ({ params: Promise.resolve({ batchId }) }) as any;

test("routes enforce authentication, the host role, a host profile and batch ownership", async () => {
  const owner = await host();
  const other = await host();
  const as = (hostProfileId: string | null, userId: string, roles = ["host"]) => { session = { user: { id: userId, roles, hostProfileId } }; };
  const body = request(csv(line("A")));
  try {
    session = null;
    assert.equal((await listRoute.POST(post(body), context())).status, 401);
    as(owner.hostId, owner.userId, ["guest"]);
    assert.equal((await listRoute.POST(post(body), context())).status, 403);
    as(null, owner.userId);
    assert.equal((await listRoute.POST(post(body), context())).status, 400);

    as(owner.hostId, owner.userId);
    const made = await listRoute.POST(post(body), context());
    assert.equal(made.status, 201);
    const batchId = (await made.json()).import.id;
    const get = new NextRequest("http://localhost/x");

    as(other.hostId, other.userId);
    assert.equal((await batchRoute.GET(get, context(batchId))).status, 404);
    assert.equal((await importRoute.POST(post({ confirm: true }), context(batchId))).status, 404);
    assert.equal((await approvalsRoute.POST(post({ withdraw: [2] }), context(batchId))).status, 404);
    assert.equal((await batchRoute.GET(get, context("not-a-uuid"))).status, 404);

    as(owner.hostId, owner.userId);
    assert.equal((await importRoute.POST(post({}), context(batchId))).status, 400, "import needs explicit confirmation");
    assert.deepEqual(await properties(owner.hostId), []);
    assert.equal((await importRoute.POST(post({ confirm: true }), context(batchId))).status, 200);
    assert.equal((await properties(owner.hostId)).length, 1);
  } finally { session = null; }
});

test("host identifiers and status are rejected in requests and ignored in the CSV", async () => {
  const owner = await host();
  const victim = await host();
  session = { user: { id: owner.userId, roles: ["host"], hostProfileId: owner.hostId } };
  try {
    for (const extra of [{ hostId: victim.hostId }, { hostProfileId: victim.hostId }, { status: "published" }]) {
      assert.equal((await listRoute.POST(post(request(csv(line("A")), extra)), context())).status, 400);
    }
    for (const extra of [{ hostId: "name" }, { status: "status" }]) {
      assert.equal((await listRoute.POST(post(request(csv(line("A")), { mapping: { ...mapping, ...extra } })), context())).status, 400);
    }
    const body = [`${header},host_id,status`, `${line("A")},${victim.hostId},published`].join("\n");
    const made = await (await listRoute.POST(post(request(body)), context())).json();
    assert.deepEqual(made.import.ignoredColumns, ["host_id", "status"]);
    const stored = await pool.query(`SELECT source_values::text || property_input::text AS text FROM property_import_rows WHERE batch_id = $1`, [made.import.id]);
    assert.ok(!stored.rows[0].text.includes(victim.hostId));
    for (const extra of [{ hostProfileId: victim.hostId }, { status: "published" }]) {
      assert.equal((await approvalsRoute.POST(post({ withdraw: [2], ...extra }), context(made.import.id))).status, 400);
      assert.equal((await importRoute.POST(post({ confirm: true, ...extra }), context(made.import.id))).status, 400);
    }
    await importRoute.POST(post({ confirm: true }), context(made.import.id));
    assert.deepEqual((await properties(owner.hostId)).map((row) => row.status), ["draft"]);
    assert.deepEqual(await properties(victim.hostId), []);
  } finally { session = null; }
});

test("malformed files are reported as a client error and save nothing", async () => {
  const owner = await host();
  session = { user: { id: owner.userId, roles: ["host"], hostProfileId: owner.hostId } };
  try {
    const bad = await listRoute.POST(post(request('name,city\n"open')), context());
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, "INVALID_CSV");
    assert.equal((await listRoute.POST(post(null), context())).status, 400);
    assert.deepEqual(await imports.listImportBatches(owner.hostId), []);
  } finally { session = null; }
});

test("while another change runs, previews and imports are refused at once and change nothing", async () => {
  const { userId, hostId } = await host();
  const other = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("B"))));
  const otherId = await imports.createImportPreview(other.hostId, other.userId, request(csv(line("A"))));
  const next = request(csv(line("C")));
  const release = await holdLock(hostId);
  try {
    const started = Date.now();
    await assert.rejects(imports.createImportPreview(hostId, userId, next), busy);
    await assert.rejects(imports.runImport(hostId, userId, id, run()), busy);
    assert.ok(Date.now() - started < 1500, "must not queue");
    session = { user: { id: userId, roles: ["host"], hostProfileId: hostId } };
    const response = await importRoute.POST(post({ confirm: true }), context(id));
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, "IMPORT_BUSY");
    // Another host is not held up.
    assert.deepEqual(statuses(await imports.runImport(other.hostId, other.userId, otherId, run())), ["imported"]);
  } finally { session = null; await release(); }
  const unchanged = await imports.getImportBatch(hostId, id);
  assert.equal(unchanged.status, "previewed");
  assert.deepEqual(statuses(unchanged), ["ready", "ready"]);
  assert.deepEqual(await auditActions(id), ["property_import_previewed"]);
  assert.equal((await imports.listImportBatches(hostId)).length, 1);
  // The same requests then succeed.
  await imports.createImportPreview(hostId, userId, next);
  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported", "imported"]);
});

test("an import interrupted by another change returns its progress and resumes without failed rows", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("B"), line("C"))));
  const edit = await pool.connect();
  let finished: Promise<unknown> | null = null;
  let waiting: Promise<unknown> | null = null;
  beforeQuery = async (sql) => {
    if (waiting || !sql.includes("INSERT INTO properties")) return;
    // Queues behind the first row, so it gets the lock before the second.
    await edit.query("BEGIN");
    waiting = lock.lockHostProperties(edit, hostId, 5000);
    await waitForLockWaiter();
    // Freed soon after: a row met while busy must not then be marked failed.
    finished = waiting.then(() => new Promise((resolve) => setTimeout(resolve, 300))).then(() => edit.query("ROLLBACK"));
  };
  let partial;
  try { partial = await imports.runImport(hostId, userId, id, run()); }
  finally { beforeQuery = null; await finished; edit.release(); }
  assert.ok(finished);
  assert.equal(partial.status, "importing");
  assert.deepEqual(statuses(partial), ["imported", "ready", "ready"]);
  assert.deepEqual(partial.rows.map((row: any) => row.attemptCount), [1, 0, 0]);
  const done = await imports.runImport(hostId, userId, id, run());
  assert.deepEqual(statuses(done), ["imported", "imported", "imported"]);
  assert.ok((await properties(hostId)).every((row) => row.status === "draft"));
  assert.equal((await properties(hostId)).length, 3);
});

test("a row failure that cannot be recorded while busy leaves the row pending", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  const edit = await pool.connect();
  let waiting: Promise<unknown> | null = null;
  beforeQuery = async (sql) => {
    if (waiting || !sql.includes("INSERT INTO properties")) return;
    await edit.query("BEGIN");
    waiting = lock.lockHostProperties(edit, hostId, 5000);
    await waitForLockWaiter();
  };
  failWhen = (sql) => sql.includes("INSERT INTO properties");
  try { await assert.rejects(imports.runImport(hostId, userId, id, run()), busy); }
  finally { beforeQuery = null; failWhen = null; await waiting; await edit.query("ROLLBACK"); edit.release(); }
  const batch = await imports.getImportBatch(hostId, id);
  assert.deepEqual([batch.status, ...statuses(batch)], ["importing", "ready"]);
  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["imported"]);
});

test("an approval waits briefly for another change, then reports busy without being recorded", async () => {
  const { userId, hostId } = await host();
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"), line("A"))));
  let release = await holdLock(hostId);
  const started = Date.now();
  try { await assert.rejects(approvals(hostId, userId, id, [3]), busy); } finally { await release(); }
  const waited = Date.now() - started;
  assert.ok(waited >= 1800 && waited < 4500, String(waited));
  assert.equal((await imports.getImportBatch(hostId, id)).rows[1].duplicateApproved, false);

  release = await holdLock(hostId);
  const approved = approvals(hostId, userId, id, [3]);
  try { await waitForLockWaiter(); } finally { await release(); }
  assert.equal((await approved).rows[1].duplicateApproved, true);
});

test("manual changes wait for another change, then report busy and save nothing", async () => {
  const { userId, hostId } = await host();
  const adminUser = await host();
  const propertyId = await hostProperties.createPropertyForHost(hostId, manual("Before"));
  const own = { params: Promise.resolve({ id: propertyId }) };
  const release = await holdLock(hostId);
  const started = Date.now();
  try {
    session = { user: { id: userId, roles: ["host"], hostProfileId: hostId } };
    const create = propertiesRoute.POST(post(manual("Blocked")));
    const update = propertyRoute.PATCH(post({ name: "Blocked" }), own);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // An admin editing this property is held by its owner's lock, not their own.
    session = { user: { id: adminUser.userId, roles: ["host", "admin"], hostProfileId: adminUser.hostId } };
    const adminUpdate = propertyRoute.PATCH(post({ name: "Blocked" }), own);
    assert.equal((await propertiesRoute.POST(post(manual("Unaffected")))).status, 201);
    assert.ok(Date.now() - started < 4000);
    for (const response of await Promise.all([create, update, adminUpdate])) {
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("retry-after"), "5");
      assert.equal((await response.json()).error.code, "PROPERTY_BUSY");
    }
  } finally { session = null; await release(); }
  const waited = Date.now() - started;
  assert.ok(waited >= 4800 && waited < 9000, String(waited));
  assert.deepEqual((await properties(hostId)).map((row) => row.name), ["Before"]);
  await hostProperties.updatePropertyForHost(propertyId, { name: "After" });
  assert.deepEqual((await properties(hostId)).map((row) => row.name), ["After"]);
});

test("a manual create and an import of the same property cannot both miss each other", async () => {
  // The manual create is part-way through when the import is asked for.
  const first = await host();
  const id = await imports.createImportPreview(first.hostId, first.userId, request(csv(line("A"))));
  beforeQuery = async (sql) => {
    if (!sql.includes("INSERT INTO properties")) return;
    beforeQuery = null;
    await assert.rejects(imports.runImport(first.hostId, first.userId, id, run()), busy);
  };
  try { await hostProperties.createPropertyForHost(first.hostId, manual("A")); } finally { beforeQuery = null; }
  assert.deepEqual(statuses(await imports.runImport(first.hostId, first.userId, id, run())), ["duplicate"]);
  assert.equal((await properties(first.hostId)).length, 1);

  // The import has checked for duplicates and is about to insert.
  const second = await host();
  const nextId = await imports.createImportPreview(second.hostId, second.userId, request(csv(line("A"))));
  let create: Promise<string> | null = null;
  let namesWhileWaiting: unknown = null;
  beforeQuery = async (sql) => {
    if (create || !sql.includes("INSERT INTO properties")) return;
    create = hostProperties.createPropertyForHost(second.hostId, manual("Other"));
    await waitForLockWaiter();
    namesWhileWaiting = await properties(second.hostId);
  };
  let imported;
  try { imported = await imports.runImport(second.hostId, second.userId, nextId, run()); } finally { beforeQuery = null; }
  await create;
  assert.deepEqual(namesWhileWaiting, []);
  assert.deepEqual(statuses(imported), ["imported"]);
  assert.deepEqual((await properties(second.hostId)).map((row) => row.name), ["A", "Other"]);
});

test("a manual edit into a match is either seen by the import or waits for it", async () => {
  const { userId, hostId } = await host();
  const propertyId = await hostProperties.createPropertyForHost(hostId, manual("Different"));
  const id = await imports.createImportPreview(hostId, userId, request(csv(line("A"))));
  beforeQuery = async (sql) => {
    if (!sql.includes("UPDATE properties")) return;
    beforeQuery = null;
    await assert.rejects(imports.runImport(hostId, userId, id, run()), busy);
  };
  try { await hostProperties.updatePropertyForHost(propertyId, { name: "A" }); } finally { beforeQuery = null; }
  assert.deepEqual(statuses(await imports.runImport(hostId, userId, id, run())), ["duplicate"]);
  assert.equal((await properties(hostId)).length, 1);
});

test("manual changes save completely or not at all", async () => {
  const { hostId } = await host();
  const missing = crypto.randomUUID();
  await assert.rejects(hostProperties.createPropertyForHost(hostId, manual("Broken", { amenityIds: [missing] })));
  assert.deepEqual(await properties(hostId), []);
  const [wifi] = await hostProperties.listAllAmenities();
  const propertyId = await hostProperties.createPropertyForHost(hostId, manual("Kept", { amenityIds: [wifi.id] }));
  await assert.rejects(hostProperties.updatePropertyForHost(propertyId, { name: "Changed", amenityIds: [missing] }));
  const kept = await pool.query("SELECT amenity_id FROM property_amenities WHERE property_id = $1", [propertyId]);
  assert.deepEqual(kept.rows, [{ amenity_id: wifi.id }]);
  assert.deepEqual((await properties(hostId)).map((row) => row.name), ["Kept"]);
  await assert.rejects(hostProperties.createPropertyForHost(hostId, manual("Live", { status: "published" })));
  await assert.rejects(hostProperties.updatePropertyForHost(propertyId, { status: "published" }));
  assert.deepEqual((await properties(hostId)).map((row) => row.status), ["draft"]);
});

test("the wait limit applies only to the host lock", async () => {
  const { hostId } = await host();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const setting = async () => (await client.query("SHOW lock_timeout")).rows[0].lock_timeout;
    const original = await setting();
    assert.equal(await lock.lockHostProperties(client, hostId, 1234), true);
    assert.equal(await setting(), original);
  } finally { await client.query("ROLLBACK"); client.release(); }
});

// Content and image changes reset this by trigger, so it always comes last.
const approvePilot = (propertyId: string) =>
  pool.query("UPDATE properties SET pilot_review_status = 'approved' WHERE id = $1", [propertyId]);

/** A draft that passes every readiness check. */
async function readyDraft() {
  const { userId, hostId } = await host();
  await pool.query(
    `UPDATE host_profiles SET host_agreement_version = $2, host_agreement_accepted_at = NOW(), default_policies_accepted_at = NOW() WHERE id = $1`,
    [hostId, readiness.CURRENT_HOST_AGREEMENT_VERSION]);
  const policy = (await pool.query("SELECT id FROM cancellation_policies LIMIT 1")).rows[0].id;
  const propertyId = await hostProperties.createPropertyForHost(hostId, manual("Ready", {
    propertyType: "Apartment", description: "A flat", countryCode: "GB", cancellationPolicyId: policy,
    addressLine1: "1 Test St", postalTown: "Liverpool", postcode: "L1 1AA", latitude: 53.4, longitude: -2.9,
  }));
  await pool.query(
    `UPDATE properties SET accommodation_vat_rate = 0, cleaning_vat_rate = 0, compliance_status = 'approved',
       public_location = private_location WHERE id = $1`, [propertyId]);
  await pool.query(
    `INSERT INTO property_compliance_items (property_id, category, applicability, owner_declared_compliant, evidence_url, review_status)
     VALUES ($1, 'fire_safety', 'required', TRUE, 'https://example.test/e', 'approved')`, [propertyId]);
  for (let n = 0; n < 3; n++) {
    await pool.query(
      `INSERT INTO property_images (property_id, blob_url, blob_pathname, content_type, size_bytes, sort_order, is_cover, created_by_user_id)
       VALUES ($1, $2, $3, 'image/jpeg', 1, $4, $5, $6)`,
      [propertyId, `https://example.test/${propertyId}/${n}.jpg`, `${propertyId}/${n}.jpg`, n, n === 0, userId]);
  }
  await approvePilot(propertyId);
  const report = await readiness.getListingReadiness(propertyId);
  assert.deepEqual(report?.missing.map((check) => check.key), []);
  return { userId, hostId, propertyId };
}
const listing = async (propertyId: string) =>
  (await pool.query("SELECT status, nightly_price::float AS price FROM properties WHERE id = $1", [propertyId])).rows[0];
async function waitForBlockedQuery() {
  for (let attempt = 0; attempt < 500; attempt++) {
    const blocked = await pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0");
    if (blocked.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("nothing was blocked");
}

test("a property that stops being ready while its publish request waits is not published", async () => {
  const changes: [string, (propertyId: string, hostId: string) => Promise<unknown>][] = [
    ["pilotReview", (id) => pool.query("UPDATE properties SET pilot_review_status = 'changes_required' WHERE id = $1", [id])],
    ["compliance", (id) => pool.query("UPDATE property_compliance_items SET valid_until = CURRENT_DATE - 1 WHERE property_id = $1", [id])],
    ["images", (id) => pool.query("DELETE FROM property_images WHERE property_id = $1 AND NOT is_cover", [id]).then(() => approvePilot(id))],
    ["basicDetails", (id) => pool.query("UPDATE properties SET description = '' WHERE id = $1", [id]).then(() => approvePilot(id))],
    ["payoutAccount", (_id, hostId) => pool.query("UPDATE host_profiles SET payout_account_status = 'restricted' WHERE id = $1", [hostId])],
  ];
  for (const [key, change] of changes) {
    const { userId, hostId, propertyId } = await readyDraft();
    const release = await holdLock(hostId);
    let response;
    try {
      session = { user: { id: userId, roles: ["host"], hostProfileId: hostId } };
      const publishing = propertyRoute.PATCH(post({ status: "published", nightlyPrice: 55 }), { params: Promise.resolve({ id: propertyId }) });
      // Reaching the lock means the first readiness check already passed.
      await waitForLockWaiter();
      await change(propertyId, hostId);
      await release();
      response = await publishing;
    } finally { session = null; }
    assert.deepEqual((await readiness.getListingReadiness(propertyId))?.missing.map((check) => check.key), [key]);
    assert.equal(response.status, 409, key);
    assert.equal((await response.json()).error.code, "LISTING_NOT_READY", key);
    assert.deepEqual(await listing(propertyId), { status: "draft", price: 100 }, key);
  }
});

test("a property that is unpublished while a publish request waits is checked again", async () => {
  const { hostId, propertyId } = await readyDraft();
  await pool.query("UPDATE properties SET status = 'published' WHERE id = $1", [propertyId]);
  const release = await holdLock(hostId);
  const publishing = hostProperties.updatePropertyForHost(propertyId, { status: "published" });
  const refused = assert.rejects(publishing, code("LISTING_NOT_READY"));
  await waitForLockWaiter();
  await pool.query("UPDATE properties SET status = 'draft', pilot_review_status = 'pending' WHERE id = $1", [propertyId]);
  await release();
  await refused;
  assert.equal((await listing(propertyId)).status, "draft");
});

test("a publish request waits for an uncommitted change to the property and then sees it", async () => {
  const { propertyId } = await readyDraft();
  const reviewer = await pool.connect();
  let refused;
  try {
    await reviewer.query("BEGIN");
    await reviewer.query("UPDATE properties SET pilot_review_status = 'changes_required' WHERE id = $1", [propertyId]);
    refused = assert.rejects(hostProperties.updatePropertyForHost(propertyId, { status: "published" }), code("LISTING_NOT_READY"));
    await waitForBlockedQuery();
    await reviewer.query("COMMIT");
  } finally { reviewer.release(); }
  await refused;
  assert.equal((await listing(propertyId)).status, "draft");
});

test("a review cannot slip in between the final readiness check and the save", async () => {
  const { propertyId } = await readyDraft();
  const reviewer = await host();
  let review: Promise<unknown> | null = null;
  let duringSave: unknown = null;
  beforeQuery = async (sql) => {
    if (!sql.includes("UPDATE properties")) return;
    beforeQuery = null;
    review = readiness.reviewPilotListing(propertyId, reviewer.userId, "changes_required", "Not ready");
    await waitForBlockedQuery();
    duringSave = (await readiness.getListingReadiness(propertyId))?.ready;
  };
  try { await hostProperties.updatePropertyForHost(propertyId, { status: "published" }); } finally { beforeQuery = null; }
  assert.equal(duringSave, true, "still ready at the moment it was saved");
  assert.equal((await listing(propertyId)).status, "published");
  await review;
});

test("readiness rules are otherwise unchanged", async () => {
  const { hostId, propertyId } = await readyDraft();
  const release = await holdLock(hostId);
  const publishing = hostProperties.updatePropertyForHost(propertyId, { status: "published" });
  await waitForLockWaiter();
  await release();
  await publishing;
  assert.equal((await listing(propertyId)).status, "published", "still ready after waiting");
  // Saving an already published listing is not re-checked, as before.
  await pool.query("UPDATE properties SET pilot_review_status = 'pending' WHERE id = $1", [propertyId]);
  await hostProperties.updatePropertyForHost(propertyId, { status: "published", nightlyPrice: 60 });
  assert.deepEqual(await listing(propertyId), { status: "published", price: 60 });
});

const publishState = async (propertyId: string) => (await pool.query(
  `SELECT to_jsonb(p) - 'updated_at' - 'location_updated_at' AS property,
          ARRAY(SELECT amenity_id FROM property_amenities WHERE property_id = p.id ORDER BY 1) AS amenities
   FROM properties p WHERE id = $1`, [propertyId])).rows[0];
const patch = async (owner: { userId: string; hostId: string; propertyId: string }, body: unknown) => {
  session = { user: { id: owner.userId, roles: ["host"], hostProfileId: owner.hostId } };
  try { return await propertyRoute.PATCH(post(body), { params: Promise.resolve({ id: owner.propertyId }) }); }
  finally { session = null; }
};
/** What the edit page submits after loading a property and changing only its status. */
async function editPagePayload(propertyId: string, status: string) {
  const p = (await hostProperties.getHostPropertyDetail(propertyId))!;
  return {
    name: p.name, propertyType: p.propertyType ?? "", description: p.description ?? "", city: p.city,
    district: p.district ?? "", countryCode: p.countryCode ?? "", addressLine1: p.addressLine1 ?? "",
    addressLine2: p.addressLine2 ?? "", postalTown: p.postalTown ?? "", county: p.county ?? "",
    postcode: p.postcode ?? "", latitude: p.latitude, longitude: p.longitude, maxGuests: p.maxGuests,
    bedrooms: p.bedrooms ?? 0, bathrooms: Number(p.bathrooms ?? 1), nightlyPrice: Number(p.nightlyPrice),
    cleaningFee: Number(p.cleaningFee ?? 0), minStayNights: p.minStayNights ?? 1, maxStayNights: p.maxStayNights ?? 365,
    cancellationPolicyId: p.cancellationPolicyId || null, checkInTime: p.checkInTime ?? "15:00",
    checkOutTime: p.checkOutTime ?? "11:00", houseRules: p.houseRules ?? "", status,
    amenityIds: p.amenities.map((amenity: any) => amenity.id),
  };
}

const reviewFirst =
  "Your changes need a HOST review before this listing can be published, so nothing was saved. " +
  "Set the status to Draft and save your changes, then publish once HOST has approved them.";

test("publishing together with an edit that needs review is refused and saves nothing", async () => {
  const [wifi] = await hostProperties.listAllAmenities();
  const edits: Record<string, unknown>[] = [
    { nightlyPrice: 55 }, { name: "New name" }, { description: "New text" }, { propertyType: "House" }, { city: "Leeds" },
    { maxGuests: 9 }, { cleaningFee: 5 }, { checkInTime: "16:00" }, { latitude: 51, longitude: -1 }, { postcode: "LS1 1AA" },
    // Filling in an empty optional field is an edit; so is emptying one below.
    { county: "Merseyside" }, { district: "Centre" }, { addressLine2: "Flat 2" }, { houseRules: "No smoking" },
    // Incomplete as well as unreviewed.
    { description: "" },
  ];
  for (const status of ["draft", "paused"]) {
    const owner = await readyDraft();
    await pool.query("UPDATE properties SET status = $2 WHERE id = $1", [owner.propertyId, status]);
    const before = await publishState(owner.propertyId);
    assert.equal(before.property.pilot_review_status, "approved");
    for (const edit of edits) {
      const response = await patch(owner, { ...edit, status: "published", amenityIds: [wifi.id] });
      assert.equal(response.status, 409, JSON.stringify(edit));
      const { error } = await response.json();
      assert.equal(error.code, "LISTING_NOT_READY");
      assert.equal(error.message, reviewFirst +
        (edit.description === "" ? " Your changes also leave these requirements incomplete: Listing details." : ""));
      assert.deepEqual(await publishState(owner.propertyId), before, JSON.stringify(edit));
    }
  }
  const owner = await readyDraft();
  await pool.query("UPDATE properties SET house_rules = 'No pets' WHERE id = $1", [owner.propertyId]);
  await approvePilot(owner.propertyId);
  assert.equal((await patch(owner, { houseRules: "", status: "published" })).status, 409);
  assert.equal((await publishState(owner.propertyId)).property.house_rules, "No pets");
});

test("the edit page can publish reviewed content it did not change", async () => {
  const [wifi] = await hostProperties.listAllAmenities();
  for (const status of ["draft", "paused"]) {
    const owner = await readyDraft();
    await pool.query("UPDATE properties SET status = $2 WHERE id = $1", [owner.propertyId, status]);
    const before = (await publishState(owner.propertyId)).property;
    for (const field of ["district", "address_line_2", "county", "house_rules"]) assert.equal(before[field], null, field);
    const payload = await editPagePayload(owner.propertyId, "published");
    assert.deepEqual([payload.district, payload.houseRules], ["", ""]);
    // Amenities are not part of the review, as before.
    const response = await patch(owner, { ...payload, amenityIds: [wifi.id] });
    assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
    const after = await publishState(owner.propertyId);
    assert.deepEqual(after.property, { ...before, status: "published" });
    assert.deepEqual(after.amenities, [wifi.id]);
  }
});

const reviewPending =
  "This listing needs a HOST review before it can be published. " +
  "Set the status to Draft and save any changes, then publish once HOST has approved it.";

test("only a listing blocked by pilot review alone gets the review message", async () => {
  const refusal = async (owner: Awaited<ReturnType<typeof readyDraft>>) => {
    const response = await patch(owner, { status: "published" });
    assert.equal(response.status, 409);
    const { error } = await response.json();
    assert.equal(error.code, "LISTING_NOT_READY");
    return error.message;
  };
  for (const listingStatus of ["draft", "paused"]) {
    for (const review of ["pending", "changes_required"]) {
      const owner = await readyDraft();
      await pool.query("UPDATE properties SET status = $2, pilot_review_status = $3 WHERE id = $1", [owner.propertyId, listingStatus, review]);
      assert.equal(await refusal(owner), reviewPending);
    }
  }
  const other = await readyDraft();
  await pool.query("UPDATE host_profiles SET payout_account_status = 'restricted' WHERE id = $1", [other.hostId]);
  assert.equal(await refusal(other), "Complete these listing requirements before publishing: Stripe payout account.");
  await pool.query("UPDATE properties SET pilot_review_status = 'pending' WHERE id = $1", [other.propertyId]);
  assert.equal(await refusal(other), "Complete these listing requirements before publishing: Stripe payout account, HOST pilot review.");
  assert.equal(new readiness.ListingReadinessError().message, "The listing is not ready to publish.");
});

test("an edit saved as a draft can be published once it has been reviewed again", async () => {
  const owner = await readyDraft();
  assert.equal((await patch(owner, { ...await editPagePayload(owner.propertyId, "draft"), nightlyPrice: 55 })).status, 200);
  assert.equal((await publishState(owner.propertyId)).property.pilot_review_status, "pending");
  const before = await publishState(owner.propertyId);
  const waiting = await patch(owner, { status: "published", nightlyPrice: 60 });
  assert.equal(waiting.status, 409);
  assert.equal((await waiting.json()).error.message, reviewPending);
  assert.deepEqual(await publishState(owner.propertyId), before);
  await approvePilot(owner.propertyId);
  assert.equal((await patch(owner, await editPagePayload(owner.propertyId, "published"))).status, 200);
  assert.deepEqual(await listing(owner.propertyId), { status: "published", price: 55 });
});

test("editing an already published listing still returns it to draft for review", async () => {
  // A blank over an empty field keeps counting as an edit here, as before.
  for (const edit of [{ nightlyPrice: 55 }, { houseRules: "" }]) {
    const owner = await readyDraft();
    assert.equal((await patch(owner, { status: "published" })).status, 200);
    assert.equal((await patch(owner, { ...edit, status: "published" })).status, 200);
    const { property } = await publishState(owner.propertyId);
    assert.deepEqual([property.status, property.pilot_review_status], ["draft", "pending"]);
  }
});
