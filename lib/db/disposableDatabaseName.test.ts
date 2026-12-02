import test from "node:test";
import assert from "node:assert/strict";
import {
  assertDisposableDatabaseName,
  createDatabaseStatement,
  createDisposableDatabase,
  createDisposableDatabaseName,
  disposableSuiteOf,
  DISPOSABLE_DATABASE_PREFIXES,
  dropDatabaseStatement,
  dropDisposableDatabase,
  type DisposableSuite,
} from "./disposableDatabaseName";

// Database-free: fake clients record the SQL they would have sent.
const HEX = "0123456789abcdef";
const SUITES = Object.keys(DISPOSABLE_DATABASE_PREFIXES) as DisposableSuite[];

test("each suite generates names with only its own prefix and 16 lowercase hex characters", () => {
  for (const suite of SUITES) {
    const name = createDisposableDatabaseName(suite);
    assert.match(name, new RegExp(`^${DISPOSABLE_DATABASE_PREFIXES[suite]}[0-9a-f]{16}$`));
    assert.equal(disposableSuiteOf(name), suite);
  }
  assert.equal(createDisposableDatabaseName("cleanupPreview", () => Buffer.from(HEX, "hex")), `host_cleanup_preview_${HEX}`);
});

test("names outside a suite's exact pattern are refused", () => {
  const refused: [DisposableSuite, unknown][] = [
    ["propertyImports", `host_cleanup_preview_${HEX}`], // another suite's prefix
    ["propertyImports", `host_property_import_${HEX.toUpperCase()}`],
    ["propertyImports", `host_property_import_${HEX.slice(1)}`],
    ["propertyImports", `host_property_import_${HEX}0`],
    ["propertyImports", `host_property_import_0123456789abcdeg`],
    ["propertyImports", `host_property_import_${HEX}"; DROP DATABASE host_disposable; --`],
    ["propertyImports", `host_property_import_ ${HEX.slice(1)}`],
    ["propertyImports", `Host_property_import_${HEX}`],
    ["recordedMigration", "host_disposable"],
    ["recordedMigration", "host_test"],
    ["recordedMigration", "postgres"],
    ["recordedMigration", "template0"],
    ["recordedMigration", ""],
    ["recordedMigration", null],
    ["recordedMigration", 42],
  ];
  for (const [suite, name] of refused) {
    assert.throws(() => assertDisposableDatabaseName(suite, name), /Refusing a database name/, String(name));
  }
  assert.throws(() => assertDisposableDatabaseName("other" as DisposableSuite, `host_property_import_${HEX}`), /Unknown disposable test suite/);
  assert.throws(() => createDisposableDatabaseName("propertyImports", () => Buffer.from("00", "hex")), /Refusing/);
  for (const name of ["host_disposable", "host_test", "postgres", "template1", `host_property_import_${HEX.toUpperCase()}`]) {
    assert.equal(disposableSuiteOf(name), null, name);
  }
});

test("statements quote the checked name as an identifier and use template0", () => {
  const name = `host_recorded_migration_${HEX}`;
  assert.equal(createDatabaseStatement("recordedMigration", name), `CREATE DATABASE "${name}" TEMPLATE template0`);
  assert.equal(dropDatabaseStatement("recordedMigration", name), `DROP DATABASE "${name}"`);
  assert.throws(() => createDatabaseStatement("recordedMigration", 'x" TEMPLATE host_disposable --'), /Refusing/);
  assert.throws(() => dropDatabaseStatement("cleanupPreview", name), /Refusing/);
});

function fakeAdmin(state: { exists: boolean; owned: boolean; sessions: number }) {
  const sent: string[] = [];
  return {
    sent,
    query: async (sql: string) => {
      sent.push(sql);
      if (sql.includes("FROM pg_database d")) {
        return { rows: state.exists ? [{ owned: state.owned, sessions: state.sessions }] : [] };
      }
      return { rows: [] };
    },
  };
}

test("create sends only the checked statement", async () => {
  const admin = fakeAdmin({ exists: true, owned: true, sessions: 0 });
  await createDisposableDatabase(admin, "propertyImports", `host_property_import_${HEX}`);
  assert.deepEqual(admin.sent, [`CREATE DATABASE "host_property_import_${HEX}" TEMPLATE template0`]);
  await assert.rejects(createDisposableDatabase(admin, "propertyImports", "host_disposable"), /Refusing/);
  assert.equal(admin.sent.length, 1);
});

test("drop happens only for an existing, owned database with no other session", async () => {
  const name = `host_cleanup_preview_${HEX}`;
  const ok = fakeAdmin({ exists: true, owned: true, sessions: 0 });
  await dropDisposableDatabase(ok, "cleanupPreview", name);
  assert.equal(ok.sent.at(-1), `DROP DATABASE "${name}"`);
  assert.doesNotMatch(ok.sent.join("\n"), /FORCE/);

  for (const [state, reason] of [
    [{ exists: false, owned: true, sessions: 0 }, /does not exist/],
    [{ exists: true, owned: false, sessions: 0 }, /not owned by the connected role/],
    [{ exists: true, owned: true, sessions: 2 }, /2 other session/],
  ] as const) {
    const admin = fakeAdmin(state);
    await assert.rejects(dropDisposableDatabase(admin, "cleanupPreview", name), reason);
    assert.ok(admin.sent.every((sql) => !sql.startsWith("DROP")), "nothing was dropped");
  }
  const untouched = fakeAdmin({ exists: true, owned: true, sessions: 0 });
  await assert.rejects(dropDisposableDatabase(untouched, "cleanupPreview", "host_disposable"), /Refusing/);
  assert.deepEqual(untouched.sent, [], "a refused name never reaches the server");
});
