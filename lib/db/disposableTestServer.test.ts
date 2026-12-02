import test from "node:test";
import assert from "node:assert/strict";
import {
  allowListedEnvironment,
  checkDisposableConnectionSettings,
  DISPOSABLE_MARKER,
  prepareDisposableConnection,
  serverIdentityProblems,
  verifyDisposableTestServer,
  type ServerIdentity,
} from "./disposableTestServer";

// Database-free: every check runs on plain objects and a fake client.
const SECRET = "s3cret-Value-Never-Shown";
const good = () => ({
  NODE_TEST_CONTEXT: "child-v8",
  DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1:55432/host_disposable",
  TEST_DATABASE_HOST: "127.0.0.1",
  HOST_DISPOSABLE_DB_PASSWORD: SECRET,
  Path: "C:\\Windows",
});

function refused(change: Record<string, string | undefined>, reason: RegExp, options?: { requireTestRunner?: boolean }) {
  const env: Record<string, string | undefined> = { ...good(), ...change };
  for (const [name, value] of Object.entries(change)) if (value === undefined) delete env[name];
  assert.throws(() => checkDisposableConnectionSettings(env, options), (error: Error) => {
    assert.match(error.message, reason);
    assert.ok(!error.message.includes(SECRET), "the password never appears in an error");
    assert.ok(!error.message.includes("other-secret"), "values of other settings never appear in an error");
    return true;
  });
}

test("the exact disposable settings are accepted", () => {
  const url = checkDisposableConnectionSettings(good());
  assert.equal(url.toString(), "postgresql://host_disposable_tests@127.0.0.1:55432/host_disposable");
  assert.doesNotThrow(() => checkDisposableConnectionSettings({ ...good(), DATABASE_URL: "postgres://host_disposable_tests@127.0.0.1:55432/host_disposable" }));
});

test("the test runner context is required unless a maintenance script opts out", () => {
  refused({ NODE_TEST_CONTEXT: undefined }, /Node test runner/);
  const { NODE_TEST_CONTEXT: _, ...withoutContext } = good();
  assert.doesNotThrow(() => checkDisposableConnectionSettings(withoutContext, { requireTestRunner: false }));
});

test("only the exact test worker marker child-v8 is accepted", () => {
  for (const marker of ["", "child", "1", "true", "CHILD-V8", "child-v8 ", " child-v8", "child-v80", "other-secret"]) {
    refused({ NODE_TEST_CONTEXT: marker }, /Node test runner/);
  }
  assert.doesNotThrow(() => checkDisposableConnectionSettings({ ...good(), NODE_TEST_CONTEXT: "child-v8" }));
});

test("NODE_OPTIONS is refused by name in test and maintenance-script mode", () => {
  for (const value of ["--require ./other-secret.js", "--import other-secret", "--test-name-pattern=x", ""]) {
    refused({ NODE_OPTIONS: value }, /NODE_OPTIONS is set/);
    refused({ NODE_OPTIONS: value, NODE_TEST_CONTEXT: undefined }, /NODE_OPTIONS is set/, { requireTestRunner: false });
  }
  const env: Record<string, string | undefined> = { ...good(), NODE_OPTIONS: "--require ./other-secret.js" };
  assert.throws(() => prepareDisposableConnection(env, { requireTestRunner: false }), /NODE_OPTIONS is set/);
  assert.equal(env.HOST_DISPOSABLE_DB_PASSWORD, SECRET, "a refused run does not take the password");
});

test("any other host, port, database, role or protocol is refused", () => {
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@localhost:55432/host_disposable" }, /host 127\.0\.0\.1/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@[::1]:55432/host_disposable" }, /host 127\.0\.0\.1/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@db.example.com:55432/host_disposable" }, /host 127\.0\.0\.1/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1/host_disposable" }, /port 55432 explicitly/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1:5432/host_disposable" }, /port 55432 explicitly/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1:55432/host_test" }, /host_disposable database/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1:55432/" }, /host_disposable database/);
  refused({ DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1:55432/host_property_import_0123456789abcdef" }, /host_disposable database/);
  refused({ DATABASE_URL: "postgresql://postgres@127.0.0.1:55432/host_disposable" }, /host_disposable_tests role/);
  refused({ DATABASE_URL: "mysql://host_disposable_tests@127.0.0.1:55432/host_disposable" }, /postgres:\/\/ or postgresql:\/\//);
  refused({ DATABASE_URL: "not a url" }, /not a valid URL/);
  refused({ DATABASE_URL: undefined }, /DATABASE_URL is not set/);
  refused({ TEST_DATABASE_HOST: "localhost" }, /TEST_DATABASE_HOST must be 127\.0\.0\.1/);
  refused({ TEST_DATABASE_HOST: undefined }, /TEST_DATABASE_HOST must be 127\.0\.0\.1/);
});

test("passwords in the URL, URL options and fragments are refused", () => {
  refused({ DATABASE_URL: "postgresql://host_disposable_tests:other-secret@127.0.0.1:55432/host_disposable" }, /must not contain a password/);
  for (const option of ["?host=db.example.com", "?port=5432", "?options=-c%20search_path%3Dx", "?sslmode=disable", "?application_name=x", "#x"]) {
    refused({ DATABASE_URL: `postgresql://host_disposable_tests@127.0.0.1:55432/host_disposable${option}` }, /options \(\?\.\.\.\) or a fragment/);
  }
});

test("PG* variables, DATABASE_URL_UNPOOLED and other database URLs are refused by name only", () => {
  for (const name of ["PGPASSWORD", "PGPASSFILE", "PGHOST", "PGPORT", "PGDATABASE", "PGOPTIONS", "PGSERVICE", "PGSSLMODE", "pguser"]) {
    refused({ [name]: "other-secret" }, new RegExp(`clear these variables first: ${name}`));
  }
  refused({ DATABASE_URL_UNPOOLED: "other-secret" }, /DATABASE_URL_UNPOOLED/);
  refused({ STAGING_DATABASE_URL: "postgresql://user:other-secret@staging.example/db" }, /other database URLs are set; clear these variables first: STAGING_DATABASE_URL/);
});

test("a missing or empty password variable is refused", () => {
  refused({ HOST_DISPOSABLE_DB_PASSWORD: undefined }, /HOST_DISPOSABLE_DB_PASSWORD is not set/);
  refused({ HOST_DISPOSABLE_DB_PASSWORD: "" }, /HOST_DISPOSABLE_DB_PASSWORD is not set/);
});

test("the password is read once, removed from the environment and given to pools only as a function", () => {
  const env: Record<string, string | undefined> = good();
  const connection = prepareDisposableConnection(env);
  assert.equal(env.HOST_DISPOSABLE_DB_PASSWORD, undefined, "the password is removed from the environment");
  assert.equal(connection.password(), SECRET);
  assert.ok(!connection.url.toString().includes(SECRET));

  const config = connection.poolConfig("host_disposable");
  assert.deepEqual({ ...config, password: undefined }, {
    host: "127.0.0.1", port: 55432, database: "host_disposable", user: "host_disposable_tests", password: undefined,
  });
  assert.equal(typeof config.password, "function");
  assert.equal(config.password(), SECRET);
  assert.ok(!("connectionString" in config), "pg would replace a password function with a connection string's empty password");

  assert.throws(() => prepareDisposableConnection(env), /HOST_DISPOSABLE_DB_PASSWORD is not set/, "a second call fails");
});

const identity = (change: Partial<ServerIdentity> = {}): ServerIdentity => ({
  database: "host_disposable",
  role: "host_disposable_tests",
  superuser: true,
  clusterName: "host_disposable",
  version: 160015,
  marker: DISPOSABLE_MARKER,
  remoteExtensions: 0,
  foreignServers: 0,
  ...change,
});

test("the connected server must identify as the disposable cluster", () => {
  assert.deepEqual(serverIdentityProblems(identity()), []);
  const cases: [Partial<ServerIdentity>, RegExp][] = [
    [{ database: "host_test" }, /connected database is not host_disposable/],
    [{ role: "postgres" }, /connected role is not host_disposable_tests/],
    [{ superuser: false }, /not the cluster's superuser test role/],
    [{ clusterName: "" }, /cluster_name is not host_disposable/],
    [{ version: 120000 }, /older than PostgreSQL 13/],
    [{ marker: null }, /marker comment/],
    [{ marker: DISPOSABLE_MARKER + " " }, /marker comment/],
    [{ remoteExtensions: 1 }, /dblink or postgres_fdw/],
    [{ foreignServers: 1 }, /foreign servers/],
  ];
  for (const [change, reason] of cases) {
    const problems = serverIdentityProblems(identity(change));
    assert.equal(problems.length, 1, JSON.stringify(change));
    assert.match(problems[0], reason);
  }
});

test("verification reads the identity in one query and fails closed", async () => {
  const client = (rows: unknown[]) => ({ query: async () => ({ rows }) });
  await verifyDisposableTestServer(client([identity()]));
  await assert.rejects(verifyDisposableTestServer(client([identity({ clusterName: "staging" })])), /cluster_name is not host_disposable\. Nothing was created/);
  await assert.rejects(verifyDisposableTestServer(client([])), /did not report its identity/);
});

test("child processes receive only the allow-listed variables and the additions", () => {
  const env = allowListedEnvironment(
    {
      Path: "C:\\Windows", SYSTEMROOT: "C:\\Windows", TEMP: "t", TMP: "t", USERPROFILE: "u", APPDATA: "a",
      DATABASE_URL: "postgresql://host_disposable_tests@127.0.0.1:55432/host_disposable",
      HOST_DISPOSABLE_DB_PASSWORD: SECRET, PGPASSWORD: "other-secret", NODE_OPTIONS: "--x", NODE_TEST_CONTEXT: "child-v8",
      STRIPE_SECRET_KEY: "other-secret",
    },
    { DATABASE_URL: "child", CONFIRM_GENERATED_TEST_CLEANUP: "" },
  );
  assert.deepEqual(env, {
    Path: "C:\\Windows", SYSTEMROOT: "C:\\Windows", TEMP: "t", TMP: "t", USERPROFILE: "u", APPDATA: "a",
    DATABASE_URL: "child", CONFIRM_GENERATED_TEST_CLEANUP: "",
  });
});
