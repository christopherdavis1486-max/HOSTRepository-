/**
 * Lists databases left behind on the disposable test cluster by the
 * portfolio-import database suites (docs/disposable-test-cluster.md).
 *
 *   --disposable-cluster          required; lists only, changes nothing
 *   --disposable-cluster --drop   also drops leftovers that pass every check
 *
 * Applies the same connection guard as the suites, except that it is not run
 * by the test runner. It drops a database only when its name matches one of
 * the three suite patterns exactly, it is owned by the test role and it has
 * no session; each drop re-checks all three. Anything else on the cluster is
 * listed and never touched. Stop every suite before using --drop.
 *
 * The name checks are application code, not a PostgreSQL permission
 * boundary: the test role is a superuser on this cluster.
 */
import { Pool } from "pg";
import {
  DISPOSABLE_ROLE,
  DISPOSABLE_START_DATABASE,
  prepareDisposableConnection,
  verifyDisposableTestServer,
} from "../lib/db/disposableTestServer";
import { disposableSuiteOf, dropDisposableDatabase } from "../lib/db/disposableDatabaseName";

type Row = { name: string; owner: string; sessions: number };

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--disposable-cluster" && arg !== "--drop");
  if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(" ")}`);
  if (!args.includes("--disposable-cluster")) {
    throw new Error("Pass --disposable-cluster to confirm this targets the disposable test cluster. Nothing was done.");
  }
  const drop = args.includes("--drop");

  const connection = prepareDisposableConnection(process.env, { requireTestRunner: false });
  const admin = new Pool({ ...connection.poolConfig(DISPOSABLE_START_DATABASE), max: 1, connectionTimeoutMillis: 5000 });
  try {
    await verifyDisposableTestServer(admin);
    const { rows } = await admin.query<Row>(
      `SELECT d.datname AS name, pg_get_userbyid(d.datdba) AS owner,
              (SELECT COUNT(*)::int FROM pg_stat_activity a
                WHERE a.datname = d.datname AND a.pid <> pg_backend_pid()) AS sessions
         FROM pg_database d
        ORDER BY d.datname`,
    );

    const leftovers = rows.filter((row) => disposableSuiteOf(row.name) !== null);
    console.log(`Cluster checked. Mode: ${drop ? "DROP leftovers that pass every check" : "LIST ONLY - nothing will be changed"}.`);
    console.table(rows.map((row) => ({
      database: row.name,
      owner: row.owner,
      sessions: row.sessions,
      kind: disposableSuiteOf(row.name) ?? "not a test database (never touched)",
    })));
    console.log(`${leftovers.length} leftover test database(s).`);
    if (!drop) return;

    let dropped = 0;
    for (const row of leftovers) {
      const suite = disposableSuiteOf(row.name)!;
      if (row.owner !== DISPOSABLE_ROLE || row.sessions !== 0) {
        console.log(`Skipping ${row.name}: owner ${row.owner}, ${row.sessions} session(s).`);
        continue;
      }
      await dropDisposableDatabase(admin, suite, row.name);
      console.log(`Dropped ${row.name}.`);
      dropped++;
    }
    console.log(`Dropped ${dropped} of ${leftovers.length} leftover test database(s).`);
  } finally {
    await admin.end();
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
