import crypto from "node:crypto";
import { escapeIdentifier } from "pg";

/**
 * Names of the temporary databases the portfolio-import database suites
 * create on the disposable test cluster (docs/disposable-test-cluster.md).
 *
 * These checks run in test code. They are not a PostgreSQL permission
 * boundary: the cluster's test role is a superuser and the server itself
 * would let it create or drop any database. Only these checks, made
 * immediately before each CREATE DATABASE and DROP DATABASE, keep the
 * suites to their own names.
 */
export const DISPOSABLE_DATABASE_PREFIXES = {
  propertyImports: "host_property_import_",
  cleanupPreview: "host_cleanup_preview_",
  recordedMigration: "host_recorded_migration_",
} as const;

export type DisposableSuite = keyof typeof DISPOSABLE_DATABASE_PREFIXES;

const SUFFIX = /^[0-9a-f]{16}$/;
/** PostgreSQL silently truncates longer identifiers. */
const MAX_IDENTIFIER_BYTES = 63;

function prefixFor(suite: DisposableSuite): string {
  if (!Object.prototype.hasOwnProperty.call(DISPOSABLE_DATABASE_PREFIXES, suite)) {
    throw new Error("Unknown disposable test suite.");
  }
  return DISPOSABLE_DATABASE_PREFIXES[suite];
}

/** Returns the name if it is this suite's prefix followed by 16 lowercase hex characters; throws otherwise. */
export function assertDisposableDatabaseName(suite: DisposableSuite, name: unknown): string {
  const prefix = prefixFor(suite);
  if (
    typeof name !== "string" ||
    !name.startsWith(prefix) ||
    !SUFFIX.test(name.slice(prefix.length)) ||
    Buffer.byteLength(name, "utf8") > MAX_IDENTIFIER_BYTES
  ) {
    throw new Error(
      `Refusing a database name for the ${suite} suite: it must be "${prefix}" followed by 16 lowercase hex characters.`,
    );
  }
  return name;
}

/** The suite a name belongs to, or null when it is not a disposable test database name. */
export function disposableSuiteOf(name: string): DisposableSuite | null {
  for (const suite of Object.keys(DISPOSABLE_DATABASE_PREFIXES) as DisposableSuite[]) {
    try {
      assertDisposableDatabaseName(suite, name);
      return suite;
    } catch {
      // Not this suite's name.
    }
  }
  return null;
}

export function createDisposableDatabaseName(
  suite: DisposableSuite,
  randomBytes: (size: number) => Buffer = crypto.randomBytes,
): string {
  return assertDisposableDatabaseName(suite, prefixFor(suite) + randomBytes(8).toString("hex"));
}

/** CREATE DATABASE cannot take parameters, so the checked name is quoted as an identifier. */
export function createDatabaseStatement(suite: DisposableSuite, name: string): string {
  return `CREATE DATABASE ${escapeIdentifier(assertDisposableDatabaseName(suite, name))} TEMPLATE template0`;
}

export function dropDatabaseStatement(suite: DisposableSuite, name: string): string {
  return `DROP DATABASE ${escapeIdentifier(assertDisposableDatabaseName(suite, name))}`;
}

type Queryable = { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** Checks the name, then creates the database from template0. */
export async function createDisposableDatabase(admin: Queryable, suite: DisposableSuite, name: string): Promise<void> {
  await admin.query(createDatabaseStatement(suite, name));
}

/**
 * Checks the name, then confirms on the server that the database exists, is
 * owned by the connected role and has no other session, and only then drops
 * it. Never uses DROP DATABASE ... WITH (FORCE).
 */
export async function dropDisposableDatabase(admin: Queryable, suite: DisposableSuite, name: string): Promise<void> {
  assertDisposableDatabaseName(suite, name);
  const { rows } = await admin.query(
    `SELECT pg_get_userbyid(d.datdba) = current_user AS owned,
            (SELECT COUNT(*)::int FROM pg_stat_activity a
              WHERE a.datname = d.datname AND a.pid <> pg_backend_pid()) AS sessions
       FROM pg_database d
      WHERE d.datname = $1`,
    [name],
  );
  if (rows.length !== 1) throw new Error(`Not dropping ${name}: it does not exist.`);
  if (rows[0].owned !== true) throw new Error(`Not dropping ${name}: it is not owned by the connected role.`);
  if (rows[0].sessions !== 0) throw new Error(`Not dropping ${name}: it still has ${rows[0].sessions} other session(s).`);
  await admin.query(dropDatabaseStatement(suite, name));
}
