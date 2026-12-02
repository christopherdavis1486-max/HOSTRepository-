import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Pool } from "pg";
import { runMigrations } from "./migrate";
import { allowListedEnvironment, prepareDisposableConnection, verifyDisposableTestServer } from "../lib/db/disposableTestServer";
import { createDisposableDatabase, createDisposableDatabaseName, dropDisposableDatabase } from "../lib/db/disposableDatabaseName";

/**
 * Runs the real script, only ever in its rollback-only preview, on the
 * disposable test cluster (docs/disposable-test-cluster.md), in a database
 * created and dropped here.
 */
const directory = path.resolve("migrations");
const files = fs.readdirSync(directory).filter((file) => file.endsWith(".sql")).sort();
const manifestPath = path.resolve("scripts/migrationSchemaManifest.json");
const databaseName = createDisposableDatabaseName("cleanupPreview");
const GENERATED_USERS = 7_943;

let admin: Pool;
let pool: Pool;
/** The script's own connection string for the temporary database. It holds the password, so it goes only into the child's environment. */
let childDatabaseUrl: string;
let created = false;

/** The child receives only the allow-listed variables, never this process's other settings or secrets. */
const childEnvironment = () =>
  allowListedEnvironment(process.env, { DATABASE_URL: childDatabaseUrl, CONFIRM_GENERATED_TEST_CLEANUP: "" });

type Host = { userId: string; hostId: string; propertyId: string; batchId: string };
let generated: Host;
let preserved: Host;

async function host(email: string): Promise<Host> {
  const id = async (sql: string, values: unknown[]) => (await pool.query(sql, values)).rows[0].id as string;
  const userId = await id(`INSERT INTO users (email, password_hash, status) VALUES ($1, 'x', 'active') RETURNING id`, [email]);
  const hostId = await id(`INSERT INTO host_profiles (user_id) VALUES ($1) RETURNING id`, [userId]);
  const propertyId = await id(`INSERT INTO properties (host_id, name, city) VALUES ($1, 'Imported', 'X') RETURNING id`, [hostId]);
  const batchId = await id(
    `INSERT INTO property_import_batches
       (host_profile_id, created_by_user_id, client_request_id, request_sha256, file_name, file_sha256,
        column_mapping, ignored_columns, total_rows)
     VALUES ($1, $2, gen_random_uuid(), repeat('a', 64), 'x.csv', repeat('b', 64), '{}', '[]', 2) RETURNING id`,
    [hostId, userId]
  );
  await pool.query(
    `INSERT INTO property_import_rows (batch_id, row_number, source_values, property_input, status, property_id, imported_at)
     VALUES ($1, 2, '{}', '{}', 'imported', $2, NOW())`, [batchId, propertyId]
  );
  await pool.query(
    `INSERT INTO property_import_rows
       (batch_id, row_number, source_values, property_input, status, duplicate_reason, duplicate_property_id,
        duplicate_matches, duplicate_fingerprint, duplicate_approved_fingerprint, duplicate_approved_at, duplicate_approved_by)
     VALUES ($1, 3, '{}', '{}', 'duplicate', 'name_and_location', $2, '{"total":0,"items":[]}',
        repeat('c', 64), repeat('c', 64), NOW(), $3)`, [batchId, propertyId, userId]
  );
  return { userId, hostId, propertyId, batchId };
}

function preview() {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/cleanupGeneratedTestData.ts"], {
    // Type-only: Next.js types require NODE_ENV in ProcessEnv; the allow-listed environment deliberately omits it.
    env: childEnvironment() as NodeJS.ProcessEnv,
    encoding: "utf8", timeout: 120_000,
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

async function counts() {
  return (await pool.query(`SELECT
    (SELECT COUNT(*)::int FROM users) AS users, (SELECT COUNT(*)::int FROM host_profiles) AS hosts,
    (SELECT COUNT(*)::int FROM properties) AS properties, (SELECT COUNT(*)::int FROM audit_log) AS audit,
    (SELECT COUNT(*)::int FROM property_import_batches) AS batches,
    (SELECT COUNT(*)::int FROM property_import_rows) AS rows`)).rows[0];
}

/** Every preview, passing or stopped, must leave the database as it was. */
async function previewUnchanged() {
  const before = await counts();
  const result = preview();
  assert.deepEqual(await counts(), before);
  return result;
}

before(async () => {
  const connection = prepareDisposableConnection();
  admin = new Pool({ ...connection.poolConfig("host_disposable"), max: 1, connectionTimeoutMillis: 5000 });
  await verifyDisposableTestServer(admin);
  await createDisposableDatabase(admin, "cleanupPreview", databaseName);
  created = true;
  const url = new URL(connection.url.toString());
  url.pathname = "/" + databaseName;
  url.password = connection.password();
  childDatabaseUrl = url.toString();
  pool = new Pool({ ...connection.poolConfig(databaseName), max: 3, connectionTimeoutMillis: 5000 });
  await runMigrations(pool, directory, files, manifestPath);
  generated = await host("generated@test.host");
  preserved = await host("preserved@example.com");
  await pool.query(
    `INSERT INTO users (email, status) SELECT 'generated-' || n || '@test.host', 'active' FROM generate_series(2, $1::int) n`,
    [GENERATED_USERS]
  );
});

after(async () => {
  if (pool) await pool.end();
  if (created) await dropDisposableDatabase(admin, "cleanupPreview", databaseName);
  if (admin) await admin.end();
});

test("preview deletes generated imports before their host and leaves preserved imports alone", async () => {
  const { status, output } = await previewUnchanged();
  assert.equal(status, 0, output);
  assert.match(output, /Preview passed\. Transaction rolled back/);
  assert.match(output, /'property_import_rows' *│ 2 /);
  assert.match(output, /'property_import_batches' *│ 1 /);
  assert.match(output, /'host_profiles' *│ 1 /);
});

test("import audit entries still stop cleanup, and the reason is reported", async () => {
  await pool.query(
    `INSERT INTO audit_log (actor_user_id, action, object_type, object_id)
     VALUES ($1, 'property_import_previewed', 'property_import_batch', $2),
            ($1, 'property_imported', 'property', $3)`,
    [generated.userId, generated.batchId, generated.propertyId]
  );
  const importOnly = await previewUnchanged();
  assert.notEqual(importOnly.status, 0);
  assert.match(importOnly.output, /cross the protected data boundary/);
  assert.match(importOnly.output, /'property imports' *│ 2 *│ 1 /);
  assert.doesNotMatch(importOnly.output, /'other'/);
  assert.doesNotMatch(importOnly.output, /Previewing deletion/);

  await pool.query(
    `INSERT INTO audit_log (actor_user_id, action, object_type, object_id) VALUES ($1, 'booking_cancelled', 'booking', gen_random_uuid())`,
    [generated.userId]
  );
  const both = await previewUnchanged();
  assert.notEqual(both.status, 0);
  assert.match(both.output, /'property imports' *│ 2 *│ 1 /);
  assert.match(both.output, /'other' *│ 1 *│ 1 /);

  // A preserved user's audit entries neither count nor stop anything.
  await pool.query("DELETE FROM audit_log");
  await pool.query(
    `INSERT INTO audit_log (actor_user_id, action, object_type, object_id) VALUES ($1, 'property_imported', 'property', $2)`,
    [preserved.userId, preserved.propertyId]
  );
  const unrelated = await previewUnchanged();
  assert.equal(unrelated.status, 0, unrelated.output);
  assert.doesNotMatch(unrelated.output, /'property imports'/);
});

test("imports linking generated and preserved data stop cleanup", async () => {
  const cases: [string, string, unknown[], string, unknown[]][] = [
    ["generated_imports_created_by_preserved_user",
      "UPDATE property_import_batches SET created_by_user_id = $1 WHERE id = $2", [preserved.userId, generated.batchId],
      "UPDATE property_import_batches SET created_by_user_id = $1 WHERE id = $2", [generated.userId, generated.batchId]],
    ["preserved_imports_created_by_generated_user",
      "UPDATE property_import_batches SET created_by_user_id = $1 WHERE id = $2", [generated.userId, preserved.batchId],
      "UPDATE property_import_batches SET created_by_user_id = $1 WHERE id = $2", [preserved.userId, preserved.batchId]],
    ["generated_import_rows_with_preserved_links",
      "UPDATE property_import_rows SET duplicate_property_id = $1 WHERE batch_id = $2 AND row_number = 3", [preserved.propertyId, generated.batchId],
      "UPDATE property_import_rows SET duplicate_property_id = $1 WHERE batch_id = $2 AND row_number = 3", [generated.propertyId, generated.batchId]],
    ["preserved_import_rows_with_generated_links",
      "UPDATE property_import_rows SET duplicate_approved_by = $1 WHERE batch_id = $2 AND row_number = 3", [generated.userId, preserved.batchId],
      "UPDATE property_import_rows SET duplicate_approved_by = $1 WHERE batch_id = $2 AND row_number = 3", [preserved.userId, preserved.batchId]],
  ];
  for (const [name, breakSql, breakValues, fixSql, fixValues] of cases) {
    await pool.query(breakSql, breakValues);
    const { status, output } = await previewUnchanged();
    assert.notEqual(status, 0, name);
    assert.match(output, /property imports cross the protected data boundary/, name);
    assert.match(output, new RegExp(`'${name}' *│ 1 `));
    await pool.query(fixSql, fixValues);
  }
  assert.equal((await previewUnchanged()).status, 0);
});

test("execution stays blocked outside the approved host", async () => {
  const before = await counts();
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/cleanupGeneratedTestData.ts", "--execute"], {
    // Type-only: Next.js types require NODE_ENV in ProcessEnv; the allow-listed environment deliberately omits it.
    env: childEnvironment() as NodeJS.ProcessEnv, encoding: "utf8", timeout: 60_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Execution blocked: unexpected database host/);
  assert.deepEqual(await counts(), before);
});

test("a database without migration 050 skips the import steps", async () => {
  await pool.query("DROP TABLE property_import_rows, property_import_batches");
  const result = preview();
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /Skipping property_import_rows: table is not installed/);
  assert.match(result.output, /Skipping property_import_batches: table is not installed/);
});
