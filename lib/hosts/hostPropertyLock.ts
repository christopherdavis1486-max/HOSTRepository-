import type { Pool, PoolClient } from "pg";

/** A manual property change could not start because another change is running. */
export class HostPropertiesBusyError extends Error {
  constructor() {
    super("Your properties are being updated by another change or import. Nothing was saved. Please try again in a moment.");
  }
}

/**
 * One lock per host for every create, edit and import of its properties, so a
 * duplicate check and the write it allows cannot be separated by another
 * change. Call inside a transaction and before taking any row lock; released
 * when that transaction ends.
 *
 * With no wait, returns false at once when the lock is held. After a timed
 * wait returns false the transaction is aborted, so the caller must throw.
 */
export async function lockHostProperties(
  client: Pick<Pool | PoolClient, "query">, hostProfileId: string, waitMs: number
): Promise<boolean> {
  const key = [`property_import:${hostProfileId}`];
  if (waitMs === 0) {
    const result = await client.query(`SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked`, key);
    return result.rows[0].locked;
  }
  // The limit covers only this wait, not the caller's later statements.
  const previous = (await client.query(`SELECT current_setting('lock_timeout') AS value`)).rows[0].value;
  await client.query(`SELECT set_config('lock_timeout', $1, true)`, [`${waitMs}ms`]);
  try {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, key);
  } catch (error) {
    if ((error as { code?: string })?.code === "55P03") return false;
    throw error;
  }
  await client.query(`SELECT set_config('lock_timeout', $1, true)`, [previous]);
  return true;
}
