import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { alreadyApplied, runMigrations } from "./migrate";
import { prepareDisposableConnection, verifyDisposableTestServer } from "../lib/db/disposableTestServer";
import { createDisposableDatabase, createDisposableDatabaseName, dropDisposableDatabase } from "../lib/db/disposableDatabaseName";

/**
 * Runs only on the disposable test cluster (docs/disposable-test-cluster.md),
 * in a database created and dropped here.
 */
const MIGRATION = "050_property_import_batches.sql";
const directory = path.resolve("migrations");
const files = fs.readdirSync(directory).filter((file) => file.endsWith(".sql")).sort();
const manifestPath = path.resolve("scripts/migrationSchemaManifest.json");
const databaseName = createDisposableDatabaseName("recordedMigration");
const PENDING = "999_pending_test.sql";
const withPending = [...files, PENDING];

let admin: Pool;
let pool: Pool;
let created = false;
let temporary: string;

before(async () => {
  const connection = prepareDisposableConnection();
  admin = new Pool({ ...connection.poolConfig("host_disposable"), max: 1, connectionTimeoutMillis: 5000 });
  await verifyDisposableTestServer(admin);
  await createDisposableDatabase(admin, "recordedMigration", databaseName);
  created = true;
  pool = new Pool({ ...connection.poolConfig(databaseName), max: 3, connectionTimeoutMillis: 5000 });

  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "host-recorded-migration-"));
  for (const file of files) fs.copyFileSync(path.join(directory, file), path.join(temporary, file));
  fs.writeFileSync(path.join(temporary, PENDING), "CREATE TABLE pending_test_table (id INTEGER);");
  await runMigrations(pool, directory, files, manifestPath);
});

after(async () => {
  if (pool) await pool.end();
  if (created) await dropDisposableDatabase(admin, "recordedMigration", databaseName);
  if (admin) await admin.end();
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
});

async function assertStopped(expected: RegExp) {
  const before = [...await alreadyApplied(pool)].sort();
  await assert.rejects(runMigrations(pool, temporary, withPending, manifestPath), (error: Error) => {
    assert.match(error.message, /050_property_import_batches\.sql is recorded as applied/);
    assert.match(error.message, expected);
    return true;
  });
  assert.deepEqual([...await alreadyApplied(pool)].sort(), before, "the ledger must not change");
  const pending = await pool.query(`SELECT to_regclass('public.pending_test_table') AS name`);
  assert.equal(pending.rows[0].name, null, "no later migration may be applied");
}

test("a current recorded 050 is accepted", async () => {
  const result = await runMigrations(pool, directory, files, manifestPath);
  assert.ok(result.every((entry) => entry.outcome === "skipped"));
});

test("a recorded 050 whose table is missing stops the run", async () => {
  await pool.query("ALTER TABLE property_import_rows RENAME TO property_import_rows_hidden");
  await assertStopped(/table property_import_rows/);
  await pool.query("ALTER TABLE property_import_rows_hidden RENAME TO property_import_rows");
});

test("a recorded 050 with a weaker constraint of the same name stops the run", async () => {
  await pool.query(`ALTER TABLE property_import_rows DROP CONSTRAINT property_import_rows_duplicate_check,
    ADD CONSTRAINT property_import_rows_duplicate_check
      CHECK (status <> 'duplicate' OR duplicate_reason IS NOT NULL)`);
  await assertStopped(/property_import_rows_duplicate_check/);
  await pool.query(`ALTER TABLE property_import_rows DROP CONSTRAINT property_import_rows_duplicate_check,
    ADD CONSTRAINT property_import_rows_duplicate_check CHECK (status <> 'duplicate' OR (
      duplicate_reason IS NOT NULL AND duplicate_fingerprint IS NOT NULL AND duplicate_matches IS NOT NULL))`);
});

test("drift in an earlier migration is not newly enforced", async () => {
  await pool.query("DROP INDEX idx_audit_log_object_type_action");
  const result = await runMigrations(pool, directory, files, manifestPath);
  assert.ok(result.every((entry) => entry.outcome === "skipped"));
});

test("a missing manifest entry fails closed", async () => {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  delete manifest[MIGRATION];
  const incomplete = path.join(temporary, "manifest.json");
  fs.writeFileSync(incomplete, JSON.stringify(manifest));
  await assert.rejects(runMigrations(pool, directory, files, incomplete), /no entry in the schema manifest/);
});

test("a later pending migration still applies when 050 is current", async () => {
  const result = await runMigrations(pool, temporary, withPending, manifestPath);
  assert.deepEqual(result.at(-1), { filename: PENDING, outcome: "applied" });
  await pool.query("DROP TABLE pending_test_table");
  await pool.query("DELETE FROM schema_migrations WHERE filename = $1", [PENDING]);
});

test("the first version of 050, recorded under the same name, stops the run and is not repaired", async () => {
  await pool.query(`ALTER TABLE property_import_rows
    DROP CONSTRAINT property_import_rows_duplicate_check,
    DROP CONSTRAINT property_import_rows_approval_fingerprint_check,
    DROP CONSTRAINT property_import_rows_approval_match_check,
    DROP COLUMN duplicate_matches, DROP COLUMN duplicate_fingerprint, DROP COLUMN duplicate_approved_fingerprint,
    ADD CONSTRAINT property_import_rows_duplicate_check
      CHECK (status <> 'duplicate' OR duplicate_reason IS NOT NULL)`);
  await assertStopped(/column property_import_rows\.duplicate_matches.*duplicate_fingerprint.*duplicate_approved_fingerprint/s);
  const columns = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'property_import_rows' AND column_name = 'duplicate_matches'`
  );
  assert.equal(columns.rows.length, 0);
});
