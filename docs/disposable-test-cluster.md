# Disposable test cluster for the portfolio-import database suites

Status: **Gate 1 (code and requirements).** The container configuration, image choice and the
commands that install or start the cluster are deliberately absent. They belong to Gate 2 and
need separate review. Nothing in this document has been run yet.

## Scope

Only these suites use this cluster:

| Suite | Temporary database names |
|---|---|
| `lib/hosts/propertyImports.database.test.ts` | `host_property_import_` + 16 lowercase hex characters |
| `scripts/cleanupGeneratedTestData.database.test.ts` | `host_cleanup_preview_` + 16 lowercase hex characters |
| `scripts/recordedMigrationVerification.database.test.ts` | `host_recorded_migration_` + 16 lowercase hex characters |

Each suite connects to the starting database `host_disposable`, creates its own database from
`template0`, runs every migration in it (migration 000 installs PostGIS), and drops it at the end.

Every other database test keeps using `assertSafeTestDatabase` (`lib/db/testDatabaseGuard.ts`)
and the local `host_test` database, unchanged.

## Why the cluster must be isolated

The test role, `host_disposable_tests`, is a **superuser on this cluster only**. Migration 000 runs
`CREATE EXTENSION IF NOT EXISTS postgis`, and PostGIS is not a trusted extension, so a fresh
database from `template0` needs a superuser to install it.

A superuser can drop any database, read and write the server's files, run operating-system
programs through `COPY ... TO/FROM PROGRAM`, and install untrusted extensions. A firewall rule
for `postgres.exe` on Windows does not cover the programs PostgreSQL starts, so the boundary has
to be the environment the server runs in.

## Isolation requirements (to be implemented and reviewed in Gate 2)

1. **Container runtime:** Docker Desktop or Podman with WSL2. Not installed by Gate 1.
2. **Database container**
   - Image: `<UNRESOLVED: PostGIS 16 image name>@sha256:<UNRESOLVED digest>`.
   - Attached **only** to an internal container network, which has no route outside it.
   - No bind mounts of the Windows user profile, the repository or any other host folder. Data
     on a named volume. No access to the container runtime's socket.
   - No staging or production data, dumps or credentials, ever.
3. **Proxy container**
   - Image: `<UNRESOLVED: minimal TCP forwarder image name>@sha256:<UNRESOLVED digest>`.
   - Attached to the internal network and to one ordinary network. Publishes exactly
     `127.0.0.1:55432` on the host and forwards only to the database container's port 5432.
4. **Windows:** an inbound firewall rule that blocks port 55432 from anything but loopback.
5. **Proof of no outbound access, before first use:** from inside the database container, a
   program run by `COPY ... TO PROGRAM` must fail both to resolve an external DNS name and to
   connect to an external address. Internal-network DNS behaviour differs between container
   runtime versions, so confirm it rather than assume it.

## Required cluster settings

| Setting | Value |
|---|---|
| `cluster_name` | `host_disposable` |
| `listen_addresses` | inside the container, as needed for the proxy only |
| `pg_hba.conf` | `scram-sha-256` only, and only from the proxy's address on the internal network; no `trust` |
| Test role | `host_disposable_tests`, `LOGIN SUPERUSER`, SCRAM password |
| Starting database | `host_disposable`, owned by the cluster's administrator role, not the test role |
| Marker | `COMMENT ON DATABASE host_disposable IS 'HOST disposable test cluster 127.0.0.1:55432 - never load staging or production data'` |
| In `host_disposable` | no `dblink`, no `postgres_fdw`, no foreign servers |
| Server version | PostgreSQL 13 or later; 16 matches the project's other local rehearsals |
| PostGIS | available to `CREATE EXTENSION` |

## What the code checks

### Connection guard (`lib/db/disposableTestServer.ts`)

Before connecting, `prepareDisposableConnection()` refuses to continue unless:

- it runs in a Node test runner worker (`NODE_TEST_CONTEXT` is exactly `child-v8`, the value
  Node 24 gives each worker); the leftover script opts out of this one rule and requires
  `--disposable-cluster` instead. Anyone can set this variable, so it is not a security check;
- `NODE_OPTIONS` is not set, in the suites and in the leftover script. Preload code from
  `NODE_OPTIONS` runs before this check, so the check can only stop the run; the run block below
  refuses `NODE_OPTIONS` before the password is read;
- `DATABASE_URL` is exactly `postgresql://host_disposable_tests@127.0.0.1:55432/host_disposable`
  (or `postgres://`): host `127.0.0.1`, an explicit port `55432`, database `host_disposable`, role
  `host_disposable_tests`, **no password, no `?options` and no `#fragment`**;
- `TEST_DATABASE_HOST` is `127.0.0.1`;
- no `PG*` variable and no `DATABASE_URL_UNPOOLED` is set (node-postgres uses them as defaults);
- no other variable holds a `postgres://` or `postgresql://` URL;
- `HOST_DISPOSABLE_DB_PASSWORD` is set and not empty.

The expected values are constants in the code, not settings. Errors name the variables at fault
and never print their values.

After connecting, and before creating anything, `verifyDisposableTestServer()` requires the
connected database to be `host_disposable`, the role to be `host_disposable_tests` and a superuser,
`cluster_name` to be `host_disposable`, the marker comment above to match exactly, the server to be
PostgreSQL 13 or later, and `host_disposable` to have no `dblink`, `postgres_fdw` or foreign server.
Behind the proxy the server sees its own container address and port 5432, so host and port are
enforced by the URL check and the `127.0.0.1` publish, not by the server's own address.

### Database names (`lib/db/disposableDatabaseName.ts`)

Separately from the connection guard, each suite may use only its own prefix followed by 16
lowercase hex characters (at most 63 bytes, so PostgreSQL never shortens a name). The name is
checked again immediately before `CREATE DATABASE` and before `DROP DATABASE`, and quoted as an
identifier with node-postgres's `escapeIdentifier`. Before dropping, the suite also confirms that
the database exists, is owned by the connected role and has no other session. It never uses
`DROP DATABASE ... WITH (FORCE)`.

**These name checks are application code, not a PostgreSQL permission boundary.** The test role is
a superuser, and the server itself would let it create or drop any database, including
`host_disposable`. The isolation above is what limits the damage of a mistake.

## Password handling

- The password is never stored in the repository, a file, command history or test output.
- The run commands below prompt for it with `Read-Host -AsSecureString` and place it, for one run
  only, in `HOST_DISPOSABLE_DB_PASSWORD` in the current PowerShell process. It is removed in a
  `finally` block afterwards.
- The test process reads it once, removes it from its environment, and passes it to every pool as a
  `password` function. Pools get host, port, database and user as separate settings, because
  node-postgres replaces a `password` function with a connection string's empty password.
- node-postgres 8.23.0 would otherwise fall back to `PGPASSWORD` or the pgpass file
  (`%APPDATA%\postgresql\pgpass.conf`, a deprecated feature it does not permission-check on
  Windows). Neither is used: `PG*` variables are refused and every pool has a password.
- The cleanup suite's child process (`scripts/cleanupGeneratedTestData.ts`) builds its own pool from
  `DATABASE_URL`, so it receives a URL for its temporary database that includes the password. That
  URL is built in memory and exists only in the child's environment, which holds nothing else
  except `PATH`, `SystemRoot`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA` and
  `CONFIRM_GENERATED_TEST_CLEANUP` (empty). The script prints only the host and database name.
- Only the test worker removes the password from its own environment. The parent `node --test`
  process keeps it in its environment for the whole run.
- While a run is active, processes running as the same Windows user could read these
  environments. Do not run other untrusted software at the same time.

## Running the suites (after Gate 2 is complete and reviewed)

Run from an approved checkout of this branch that has its dependencies installed. Never use
`npm test`: it loads `.env.test.local` and runs every test. Never add `--env-file`.
`scripts/migrate.ts` loads a `.env` file from the current folder, so the block refuses to start if
one is present. Run each suite in its own new PowerShell window.

The block refuses to start if `NODE_OPTIONS` or `NODE_TEST_CONTEXT` is set in this PowerShell
process, before the password is read:

- `NODE_OPTIONS` can load code (`--require`, `--import`) into the test processes before the guard
  runs, while the password is in their environment. It can also filter tests out.
- If `NODE_TEST_CONTEXT` is already set, Node 24's `node --test` loads no test file at all. It
  prints only the warning "run() is being called recursively within a test file. skipping running
  files." and can still exit with code 0.

Neither is cleared silently; open a new window without them.

```powershell
$checkout = "<approved checkout of portfolio-import-integration with node_modules>"
Set-Location -LiteralPath $checkout -ErrorAction Stop
$here = Get-Location
$expected = (Resolve-Path -LiteralPath $checkout -ErrorAction Stop).ProviderPath.TrimEnd('\')
if ($here.Provider.Name -ne 'FileSystem' -or $here.ProviderPath.TrimEnd('\') -ne $expected) {
  throw "The current folder is not the approved checkout. Stop."
}
foreach ($item in 'package.json', 'node_modules', 'lib\db\disposableTestServer.ts') {
  if (-not (Test-Path -LiteralPath (Join-Path $expected $item))) { throw "$item is missing from the approved checkout. Stop." }
}
if (Test-Path -LiteralPath ".env") { throw "A .env file is present in this folder. Stop." }
foreach ($name in 'NODE_OPTIONS', 'NODE_TEST_CONTEXT') {
  if (Test-Path -LiteralPath "Env:$name") { throw "$name is set in this window. Open a new window without it. Stop." }
}
Get-ChildItem Env: | Where-Object { $_.Name -like 'PG*' } | ForEach-Object { Remove-Item "Env:$($_.Name)" }
Remove-Item Env:DATABASE_URL_UNPOOLED -ErrorAction SilentlyContinue
$env:DATABASE_URL = "postgresql://host_disposable_tests@127.0.0.1:55432/host_disposable"
$env:TEST_DATABASE_HOST = "127.0.0.1"
$secure = Read-Host "Disposable cluster password" -AsSecureString
try {
  $env:HOST_DISPOSABLE_DB_PASSWORD = [System.Net.NetworkCredential]::new('', $secure).Password
  # Only now, after every location and safety check: native stderr (such as Node's
  # ExperimentalWarning) and exit codes must not end the block early; the checks below decide.
  $ErrorActionPreference = 'Continue'
  if ($PSVersionTable.PSVersion.Major -ge 7) {
    $PSNativeCommandUseErrorActionPreference = $false
  }
  # Exactly one of:
  node --import tsx --experimental-test-module-mocks --test --test-reporter=tap lib/hosts/propertyImports.database.test.ts 2>&1 | Tee-Object -Variable output
  # node --import tsx --test --test-reporter=tap scripts/cleanupGeneratedTestData.database.test.ts 2>&1 | Tee-Object -Variable output
  # node --import tsx --test --test-reporter=tap scripts/recordedMigrationVerification.database.test.ts 2>&1 | Tee-Object -Variable output
  $code = $LASTEXITCODE
  $lines = @($output | ForEach-Object { "$_" })
  if ($code -ne 0) { throw "FAILED: the suite exited with code $code." }
  if ($lines -match 'called recursively|skipping running files') { throw "FAILED: Node skipped the test files (recursive run)." }
  if (-not ($lines -match '^# tests [1-9][0-9]*$')) { throw "FAILED: no tests ran (TAP test count is missing or 0)." }
  if (-not ($lines -match '^# fail 0$')) { throw "FAILED: the TAP summary does not report 0 failures." }
  Write-Host "Suite passed."
} finally {
  Remove-Item Env:HOST_DISPOSABLE_DB_PASSWORD -ErrorAction SilentlyContinue
  $secure.Dispose()
}
```

Only "Suite passed." counts as a pass. A non-zero exit code, a skipped or recursive run, a missing
or zero TAP test count, or any failure is reported as `FAILED`. These checks were confirmed with
simulated TAP output and chosen exit codes in PowerShell 7.7 and Windows PowerShell 5.1:
`$LASTEXITCODE` holds Node's exit code after the `Tee-Object` pipeline, stderr lines are captured
as error records and matched through `"$_"`, and harmless stderr warnings do not fail the run.

The location and safety checks run under the window's own error preferences. `Set-Location` uses
`-ErrorAction Stop`, so a wrong or missing checkout path stops the block before any Node command,
even where `$ErrorActionPreference` is `Continue`. The preferences are relaxed only immediately
before the Node command, and stay that way in this window afterwards; that is one reason to use a
new window for each suite.

If any setting differs, the guard stops before connecting. If the server is not the disposable
cluster, the identity check stops before anything is created.

The guard's own unit tests need no database and no settings:

```powershell
node --import tsx --test lib/db/disposableTestServer.test.ts lib/db/disposableDatabaseName.test.ts
```

## Leftover databases

A run that is killed between `CREATE DATABASE` and its `after()` hook leaves its database behind.
Use the same environment block as above, including the `NODE_OPTIONS` and `NODE_TEST_CONTEXT`
refusal, replacing the test command and the TAP checks after it with the command below. It is
not a test, so it has no TAP output; check that it exits with code 0.

```powershell
node --import tsx scripts/listDisposableTestDatabases.ts --disposable-cluster
```

This lists every database on the cluster and marks those matching one of the three suite patterns.
It changes nothing. To remove leftovers, stop every suite first, then add `--drop`:

```powershell
node --import tsx scripts/listDisposableTestDatabases.ts --disposable-cluster --drop
```

It drops only databases whose name matches a suite pattern exactly, that are owned by
`host_disposable_tests` and that have no session, re-checking each before the drop. It never
touches `host_disposable`, `postgres`, the templates or any other name.

## Open items

- Choose and pin both images by digest (placeholders above).
- Choose the container runtime and get approval to install it.
- Write and review the container configuration and the setup steps (Gate 2).
- Prove there is no outbound access from the database container, including DNS.
- Run the suites for the first time only after all of the above.
