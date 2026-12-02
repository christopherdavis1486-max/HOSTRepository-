/**
 * Connection guard for the portfolio-import database suites, which run only
 * against the dedicated disposable test cluster described in
 * docs/disposable-test-cluster.md. It is separate from, and stricter than,
 * assertSafeTestDatabase (testDatabaseGuard.ts), which stays unchanged for
 * every other test.
 *
 * Expected values are constants, never read from the environment, so no
 * setting can point these suites at another host, port or database.
 * Errors name settings, never their values, and never include the password.
 */

export const DISPOSABLE_HOST = "127.0.0.1";
export const DISPOSABLE_PORT = "55432";
export const DISPOSABLE_START_DATABASE = "host_disposable";
export const DISPOSABLE_ROLE = "host_disposable_tests";
export const DISPOSABLE_CLUSTER_NAME = "host_disposable";
export const DISPOSABLE_MARKER =
  "HOST disposable test cluster 127.0.0.1:55432 - never load staging or production data";
export const DISPOSABLE_PASSWORD_VARIABLE = "HOST_DISPOSABLE_DB_PASSWORD";
const MINIMUM_SERVER_VERSION = 130000;
/** The value Node's test runner (process isolation) gives each test worker. */
const TEST_WORKER_CONTEXT = "child-v8";

type Environment = Record<string, string | undefined>;

export class DisposableTestServerError extends Error {
  constructor(message: string) {
    super(`Disposable test server check failed: ${message}`);
    this.name = "DisposableTestServerError";
  }
}

const fail = (message: string): never => {
  throw new DisposableTestServerError(message);
};

/** Checks the connection settings without connecting. Returns the checked DATABASE_URL, which has no password. */
export function checkDisposableConnectionSettings(
  env: Environment,
  { requireTestRunner = true }: { requireTestRunner?: boolean } = {},
): URL {
  // Node 24's test runner gives each worker NODE_TEST_CONTEXT=child-v8. This only
  // shows the file runs in a test worker; anyone can set it, so it is not a security check.
  if (requireTestRunner && env.NODE_TEST_CONTEXT !== TEST_WORKER_CONTEXT) {
    fail("run this only through the Node test runner (node --test).");
  }
  // Preload code from NODE_OPTIONS runs before this check and could already have read
  // the password, so this can only stop the run. The run instructions refuse it earlier.
  if (env.NODE_OPTIONS !== undefined) {
    fail("NODE_OPTIONS is set. Clear it, open a new window and change the disposable cluster password before running again.");
  }

  const pgVariables = Object.keys(env).filter((name) => /^PG/i.test(name));
  if (pgVariables.length > 0) fail(`clear these variables first: ${pgVariables.sort().join(", ")}.`);
  if (env.DATABASE_URL_UNPOOLED !== undefined) fail("clear DATABASE_URL_UNPOOLED first.");

  if (!env.DATABASE_URL) fail("DATABASE_URL is not set.");
  let url: URL;
  try {
    url = new URL(env.DATABASE_URL!);
  } catch {
    return fail("DATABASE_URL is not a valid URL.");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") fail("DATABASE_URL must be a postgres:// or postgresql:// URL.");
  if (url.hostname !== DISPOSABLE_HOST) fail(`DATABASE_URL must use host ${DISPOSABLE_HOST}.`);
  if (url.port !== DISPOSABLE_PORT) fail(`DATABASE_URL must give port ${DISPOSABLE_PORT} explicitly.`);
  if (safeDecode(url.pathname.slice(1)) !== DISPOSABLE_START_DATABASE) fail(`DATABASE_URL must name the ${DISPOSABLE_START_DATABASE} database.`);
  if (safeDecode(url.username) !== DISPOSABLE_ROLE) fail(`DATABASE_URL must use the ${DISPOSABLE_ROLE} role.`);
  if (url.password !== "") fail(`DATABASE_URL must not contain a password; supply it through ${DISPOSABLE_PASSWORD_VARIABLE}.`);
  if (url.search !== "" || url.hash !== "") fail("DATABASE_URL must not contain options (?...) or a fragment (#...).");

  if (env.TEST_DATABASE_HOST !== DISPOSABLE_HOST) fail(`TEST_DATABASE_HOST must be ${DISPOSABLE_HOST}.`);
  if (!env[DISPOSABLE_PASSWORD_VARIABLE]) fail(`${DISPOSABLE_PASSWORD_VARIABLE} is not set.`);

  const otherUrls = Object.keys(env).filter(
    (name) => name !== "DATABASE_URL" && name !== DISPOSABLE_PASSWORD_VARIABLE && /postgres(ql)?:\/\//i.test(env[name] ?? ""),
  );
  if (otherUrls.length > 0) fail(`other database URLs are set; clear these variables first: ${otherUrls.sort().join(", ")}.`);

  return new URL(url.toString());
}

function safeDecode(text: string): string | null {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
}

export type DisposableConnection = {
  /** The checked DATABASE_URL, without a password. */
  url: URL;
  /** Returns the password; pass it as the pg Pool `password` option. */
  password: () => string;
  /** pg Pool settings for a database on the disposable cluster. */
  poolConfig: (database: string) => { host: string; port: number; database: string; user: string; password: () => string };
};

/**
 * Checks the settings, then reads the password once and removes it from the
 * environment, so no later code or child process can inherit it. A second
 * call fails because the password has been taken.
 *
 * Pools get discrete settings, not a connectionString: pg replaces a
 * `password` function with the connection string's empty password.
 */
export function prepareDisposableConnection(
  env: Environment = process.env,
  options: { requireTestRunner?: boolean } = {},
): DisposableConnection {
  const url = checkDisposableConnectionSettings(env, options);
  const secret = env[DISPOSABLE_PASSWORD_VARIABLE]!;
  delete env[DISPOSABLE_PASSWORD_VARIABLE];
  const password = () => secret;
  return {
    url,
    password,
    poolConfig: (database) => ({
      host: DISPOSABLE_HOST,
      port: Number(DISPOSABLE_PORT),
      database,
      user: DISPOSABLE_ROLE,
      password,
    }),
  };
}

export type ServerIdentity = {
  database: string;
  role: string;
  superuser: boolean;
  clusterName: string;
  version: number;
  marker: string | null;
  remoteExtensions: number;
  foreignServers: number;
};

/** Lists every way the connected server differs from the disposable cluster. */
export function serverIdentityProblems(identity: ServerIdentity): string[] {
  const problems: string[] = [];
  if (identity.database !== DISPOSABLE_START_DATABASE) problems.push(`connected database is not ${DISPOSABLE_START_DATABASE}`);
  if (identity.role !== DISPOSABLE_ROLE) problems.push(`connected role is not ${DISPOSABLE_ROLE}`);
  if (identity.superuser !== true) problems.push("connected role is not the cluster's superuser test role");
  if (identity.clusterName !== DISPOSABLE_CLUSTER_NAME) problems.push(`cluster_name is not ${DISPOSABLE_CLUSTER_NAME}`);
  if (!(identity.version >= MINIMUM_SERVER_VERSION)) problems.push("server is older than PostgreSQL 13");
  if (identity.marker !== DISPOSABLE_MARKER) problems.push(`${DISPOSABLE_START_DATABASE} does not carry the disposable-cluster marker comment`);
  if (identity.remoteExtensions !== 0) problems.push(`dblink or postgres_fdw is installed in ${DISPOSABLE_START_DATABASE}`);
  if (identity.foreignServers !== 0) problems.push(`${DISPOSABLE_START_DATABASE} defines foreign servers`);
  return problems;
}

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** Run on the first connection to host_disposable, before creating anything. */
export async function verifyDisposableTestServer(client: Queryable): Promise<void> {
  const { rows } = await client.query(
    `SELECT current_database() AS database,
            current_user AS role,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS superuser,
            current_setting('cluster_name') AS "clusterName",
            current_setting('server_version_num')::int AS version,
            shobj_description(d.oid, 'pg_database') AS marker,
            (SELECT COUNT(*)::int FROM pg_extension WHERE extname IN ('dblink', 'postgres_fdw')) AS "remoteExtensions",
            (SELECT COUNT(*)::int FROM pg_foreign_server) AS "foreignServers"
       FROM pg_database d
      WHERE d.datname = current_database()`,
  );
  if (rows.length !== 1) fail("the server did not report its identity.");
  const problems = serverIdentityProblems(rows[0] as ServerIdentity);
  if (problems.length > 0) fail(`${problems.join("; ")}. Nothing was created.`);
}

/** Variables a child process may receive, matched without regard to case (Windows names vary, such as Path). */
export const CHILD_ENVIRONMENT_ALLOW_LIST = ["PATH", "SystemRoot", "TEMP", "TMP", "USERPROFILE", "APPDATA"] as const;

/** Only the allow-listed variables from `source`, plus `additions`. Nothing else is inherited. */
export function allowListedEnvironment(source: Environment, additions: Record<string, string>): Record<string, string> {
  const allowed = new Set(CHILD_ENVIRONMENT_ALLOW_LIST.map((name) => name.toLowerCase()));
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(name.toLowerCase())) result[name] = value;
  }
  return { ...result, ...additions };
}
