import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { db, withTransaction } from "../db";
import { createPropertySchema } from "../validation/schemas";
import { lockHostProperties } from "./hostPropertyLock";
import { createPropertyForHost, listAllAmenities, listStandardCancellationPolicies } from "./hostProperties";
import {
  CsvFormatError, IMPORT_FIELDS, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS,
  ignoredColumns, mappingProblem, parseCsv,
  type ColumnMapping, type ImportField,
} from "./propertyImportCsv";
import {
  findDuplicates, prepareTarget,
  type DuplicateMatchSummary, type DuplicateReason, type MatchTarget, type PreparedTarget,
} from "./propertyImportDuplicates";
import {
  hasUnexpectedCells, readSourceValues, validateRow,
  type ImportLookups, type ImportPropertyInput, type RowError, type SourceValues,
} from "./propertyImportRows";

type Queryable = Pick<Pool | PoolClient, "query">;

/** Rows processed per request; callers repeat the request while rows remain. */
export const IMPORT_CHUNK_SIZE = 25;

export class PropertyImportError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
  }
}

/** Approvals and failure records wait this long; previews and imports never queue. */
const SHORT_WAIT_MS = 2_000;

async function lockHost(client: Queryable, hostProfileId: string, waitMs: number) {
  if (!(await lockHostProperties(client, hostProfileId, waitMs))) {
    throw new PropertyImportError("IMPORT_BUSY", "Another import or property change is in progress. Wait a moment, then try again.", 409);
  }
}

const isBusy = (error: unknown) => error instanceof PropertyImportError && error.code === "IMPORT_BUSY";

/** Strict: an unknown key, including any host identifier, is rejected. */
export const previewImportSchema = z.strictObject({
  clientRequestId: z.string().uuid(),
  fileName: z.string().trim().min(1).max(255),
  csv: z.string().min(1).max(IMPORT_MAX_BYTES),
  mapping: z.strictObject(
    Object.fromEntries(
      IMPORT_FIELDS.map(({ key }) => [key, z.string().min(1).max(10_000).optional()])
    ) as Record<ImportField, z.ZodOptional<z.ZodString>>
  ),
});

export const runImportSchema = z.strictObject({
  confirm: z.literal(true),
  retryFailed: z.boolean().default(false),
});

const rowNumberSchema = z.number().int().min(2).max(10_000_000);

/** Each approval names the exact fingerprint the host was shown. */
export const updateApprovalsSchema = z.strictObject({
  approve: z.array(z.strictObject({
    rowNumber: rowNumberSchema,
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  })).max(IMPORT_MAX_ROWS).default([]),
  withdraw: z.array(rowNumberSchema).max(IMPORT_MAX_ROWS).default([]),
}).refine(({ approve, withdraw }) => {
  const rows = [...approve.map((item) => item.rowNumber), ...withdraw];
  return rows.length > 0 && new Set(rows).size === rows.length;
}, { message: "Choose each row once" });

type PreviewRequest = z.infer<typeof previewImportSchema>;
type RunRequest = z.infer<typeof runImportSchema>;
type ApprovalRequest = z.infer<typeof updateApprovalsSchema>;

const sha256 = (value: string) => crypto.createHash("sha256").update(value, "utf8").digest("hex");

async function audit(
  client: Queryable, actorUserId: string, action: string, objectType: string,
  objectId: string, previousState: unknown, newState: unknown
) {
  await client.query(
    `INSERT INTO audit_log (actor_user_id, action, object_type, object_id, previous_state, new_state)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [actorUserId, action, objectType, objectId,
     previousState === null ? null : JSON.stringify(previousState), JSON.stringify(newState)]
  );
}

const rowTarget = (
  rowNumber: number, input: ImportPropertyInput, externalReference: string | null
): MatchTarget => ({
  key: `row:${rowNumber}`, propertyId: null, rowNumber, externalReference,
  name: input.name, city: input.city, addressLine1: input.addressLine1,
  addressLine2: input.addressLine2, postcode: input.postcode,
});

/** This host's saved properties, whatever their status. */
async function propertyTargets(
  client: Queryable, hostProfileId: string, batchId: string | null
): Promise<PreparedTarget[]> {
  const result = await client.query(
    `SELECT p.id, p.name, p.city, p.address_line_1, p.address_line_2, p.postcode,
            r.external_reference,
            CASE WHEN r.batch_id = $2::uuid THEN r.row_number END AS row_number
     FROM properties p
     LEFT JOIN property_import_rows r ON r.property_id = p.id
     WHERE p.host_id = $1
     ORDER BY p.created_at, p.id`,
    [hostProfileId, batchId]
  );
  return result.rows.map((row) => prepareTarget({
    key: row.row_number === null ? `property:${row.id}` : `row:${row.row_number}`,
    propertyId: row.id, rowNumber: row.row_number, externalReference: row.external_reference,
    name: row.name, city: row.city, addressLine1: row.address_line_1,
    addressLine2: row.address_line_2, postcode: row.postcode,
  }));
}

/** Earlier valid rows of this batch that have not become properties. */
async function earlierRowTargets(client: Queryable, batchId: string, rowNumber: number): Promise<PreparedTarget[]> {
  const result = await client.query(
    `SELECT row_number, external_reference, property_input
     FROM property_import_rows
     WHERE batch_id = $1 AND row_number < $2 AND status IN ('ready', 'duplicate', 'failed')
     ORDER BY row_number`,
    [batchId, rowNumber]
  );
  return result.rows.map((row) => prepareTarget(rowTarget(row.row_number, row.property_input, row.external_reference)));
}

type PreparedRow = {
  row_number: number;
  external_reference: string | null;
  source_values: SourceValues;
  property_input: ImportPropertyInput | null;
  status: "ready" | "invalid" | "duplicate";
  errors: RowError[];
  duplicate_reason: DuplicateReason | null;
  duplicate_property_id: string | null;
  duplicate_row_number: number | null;
  duplicate_matches: DuplicateMatchSummary | null;
  duplicate_fingerprint: string | null;
};

function prepareRows(
  csv: string, mapping: ColumnMapping, lookups: ImportLookups, existing: PreparedTarget[]
): { rows: PreparedRow[]; ignored: string[] } {
  const { headers, records } = parseCsv(csv);
  const problem = mappingProblem(headers, mapping);
  if (problem) throw new PropertyImportError("INVALID_MAPPING", problem, 400);

  const targets = [...existing];
  const rows = records.map((record): PreparedRow => {
    const values = readSourceValues(record, headers, mapping);
    const result = validateRow(values, lookups, hasUnexpectedCells(record, headers));
    const base = {
      row_number: record.rowNumber, external_reference: result.externalReference, source_values: values,
      duplicate_reason: null, duplicate_property_id: null, duplicate_row_number: null,
      duplicate_matches: null, duplicate_fingerprint: null,
    };
    if (!result.ok) return { ...base, property_input: null, status: "invalid", errors: result.errors };

    const duplicate = findDuplicates(result.input, result.externalReference, targets);
    targets.push(prepareTarget(rowTarget(record.rowNumber, result.input, result.externalReference)));
    return {
      ...base, property_input: result.input, errors: [],
      status: duplicate ? "duplicate" : "ready",
      duplicate_reason: duplicate?.reason ?? null,
      duplicate_property_id: duplicate?.propertyId ?? null,
      duplicate_row_number: duplicate?.rowNumber ?? null,
      duplicate_matches: duplicate?.matches ?? null,
      duplicate_fingerprint: duplicate?.fingerprint ?? null,
    };
  });
  return { rows, ignored: ignoredColumns(headers, mapping) };
}

async function findByRequest(
  client: Queryable, hostProfileId: string, clientRequestId: string, requestSha: string
): Promise<string | null> {
  const result = await client.query(
    `SELECT id, request_sha256 FROM property_import_batches
     WHERE host_profile_id = $1 AND client_request_id = $2`,
    [hostProfileId, clientRequestId]
  );
  const batch = result.rows[0];
  if (!batch) return null;
  if (batch.request_sha256 !== requestSha) {
    throw new PropertyImportError("REQUEST_ID_REUSED", "This upload was already used for a different file. Start a new import.", 409);
  }
  return batch.id;
}

/** Saves a preview. Never creates a property. Replaying a request returns the same batch. */
export async function createImportPreview(
  hostProfileId: string, userId: string, request: PreviewRequest
): Promise<string> {
  if (Buffer.byteLength(request.csv, "utf8") > IMPORT_MAX_BYTES) {
    throw new PropertyImportError("FILE_TOO_LARGE", "The file is larger than 1 MB.", 413);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F\uD800-\uDFFF]/u.test(request.fileName)) {
    throw new PropertyImportError("INVALID_INPUT", "The file name is not valid.", 400);
  }
  const mapping: ColumnMapping = {};
  for (const { key } of IMPORT_FIELDS) {
    if (request.mapping[key] !== undefined) mapping[key] = request.mapping[key];
  }
  const fileSha = sha256(request.csv);
  const requestSha = sha256(JSON.stringify([request.fileName, fileSha, mapping]));

  const replay = await findByRequest(db, hostProfileId, request.clientRequestId, requestSha);
  if (replay) return replay;

  const [amenities, policies] = await Promise.all([listAllAmenities(), listStandardCancellationPolicies()]);

  return withTransaction(async (client) => {
    await lockHost(client, hostProfileId, 0);
    const existing = await propertyTargets(client, hostProfileId, null);
    let prepared: ReturnType<typeof prepareRows>;
    try {
      prepared = prepareRows(request.csv, mapping, { amenities, policies }, existing);
    } catch (error) {
      if (error instanceof CsvFormatError) throw new PropertyImportError("INVALID_CSV", error.message, 400);
      throw error;
    }

    const inserted = await client.query(
      `INSERT INTO property_import_batches
         (host_profile_id, created_by_user_id, client_request_id, request_sha256,
          file_name, file_sha256, column_mapping, ignored_columns, total_rows)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
       ON CONFLICT (host_profile_id, client_request_id) DO NOTHING
       RETURNING id`,
      [hostProfileId, userId, request.clientRequestId, requestSha, request.fileName, fileSha,
       JSON.stringify(mapping), JSON.stringify(prepared.ignored), prepared.rows.length]
    );
    if (!inserted.rows[0]) {
      // A concurrent copy of this request committed first.
      return (await findByRequest(client, hostProfileId, request.clientRequestId, requestSha))!;
    }
    const batchId = inserted.rows[0].id as string;
    await client.query(
      `INSERT INTO property_import_rows
         (batch_id, row_number, external_reference, source_values, property_input, status,
          errors, duplicate_reason, duplicate_property_id, duplicate_row_number,
          duplicate_matches, duplicate_fingerprint)
       SELECT $1::uuid, r.row_number, r.external_reference, r.source_values,
              CASE WHEN r.status = 'invalid' THEN NULL ELSE r.property_input END, r.status,
              r.errors, r.duplicate_reason, r.duplicate_property_id, r.duplicate_row_number,
              r.duplicate_matches, r.duplicate_fingerprint
       FROM jsonb_to_recordset($2::jsonb) AS r(
         row_number INTEGER, external_reference TEXT, source_values JSONB, property_input JSONB,
         status TEXT, errors JSONB, duplicate_reason TEXT, duplicate_property_id UUID,
         duplicate_row_number INTEGER, duplicate_matches JSONB, duplicate_fingerprint TEXT)`,
      [batchId, JSON.stringify(prepared.rows)]
    );
    const count = (status: string) => prepared.rows.filter((row) => row.status === status).length;
    await audit(client, userId, "property_import_previewed", "property_import_batch", batchId, null, {
      fileName: request.fileName, fileSha256: fileSha, totalRows: prepared.rows.length,
      ready: count("ready"), invalid: count("invalid"), duplicate: count("duplicate"),
    });
    return batchId;
  });
}

// A failed row is pending again only after an explicit retry request.
const PENDING = `(status = 'ready' OR (status = 'duplicate' AND duplicate_approved_at IS NOT NULL))`;

type Batch = { id: string; status: "previewed" | "importing" | "completed" };

/**
 * Every change to a batch takes the per-host lock and then the batch row, in
 * that order. The host lock also makes the duplicate check and the insert one
 * step across concurrent imports and manual changes. Both are released at
 * transaction end.
 */
async function lockBatch(client: PoolClient, hostProfileId: string, batchId: string, waitMs = 0): Promise<Batch> {
  await lockHost(client, hostProfileId, waitMs);
  const result = await client.query(
    `SELECT id, status FROM property_import_batches
     WHERE id = $1 AND host_profile_id = $2 FOR UPDATE`,
    [batchId, hostProfileId]
  );
  if (!result.rows[0]) throw new PropertyImportError("IMPORT_NOT_FOUND", "Import not found.", 404);
  return result.rows[0];
}

async function pendingCount(client: Queryable, batchId: string): Promise<number> {
  const result = await client.query(
    `SELECT COUNT(*)::int AS count FROM property_import_rows WHERE batch_id = $1 AND ${PENDING}`,
    [batchId]
  );
  return result.rows[0].count;
}

/**
 * Called in the same transaction as whatever settled the last pending row, so
 * that outcome, the completed state and the completion audit commit together.
 */
async function completeIfSettled(client: Queryable, userId: string, batch: Batch) {
  if (batch.status !== "importing" || (await pendingCount(client, batch.id)) > 0) return;
  await client.query(
    `UPDATE property_import_batches SET status = 'completed', completed_at = clock_timestamp() WHERE id = $1`,
    [batch.id]
  );
  const counts = await client.query(
    `SELECT status, COUNT(*)::int AS count FROM property_import_rows WHERE batch_id = $1 GROUP BY status`,
    [batch.id]
  );
  await audit(client, userId, "property_import_completed", "property_import_batch", batch.id, { status: "importing" }, {
    status: "completed", rows: Object.fromEntries(counts.rows.map((row) => [row.status, row.count])),
  });
}

/**
 * Approving imports nothing. An approval is accepted only for the fingerprint
 * currently recorded, and can be withdrawn until the row has been imported.
 */
export async function updateApprovals(
  hostProfileId: string, userId: string, batchId: string, request: ApprovalRequest
) {
  await withTransaction(async (client) => {
    const batch = await lockBatch(client, hostProfileId, batchId, SHORT_WAIT_MS);
    const result = await client.query(
      `SELECT id, row_number, status, duplicate_fingerprint, duplicate_approved_fingerprint
       FROM property_import_rows
       WHERE batch_id = $1 AND row_number = ANY($2::int[]) FOR UPDATE`,
      [batchId, [...request.approve.map((item) => item.rowNumber), ...request.withdraw]]
    );
    const rows = new Map(result.rows.map((row) => [row.row_number as number, row]));
    const reviewable = (rowNumber: number) => {
      const row = rows.get(rowNumber);
      if (row?.status === "imported") {
        throw new PropertyImportError("ROW_ALREADY_IMPORTED", `Row ${rowNumber} has already been imported.`, 409);
      }
      if (!row?.duplicate_fingerprint || !["duplicate", "failed"].includes(row.status)) {
        throw new PropertyImportError("INVALID_ROWS", `Row ${rowNumber} is not a duplicate that can be reviewed.`, 400);
      }
      return row;
    };

    const approveIds: string[] = [];
    for (const { rowNumber, fingerprint } of request.approve) {
      const row = reviewable(rowNumber);
      if (row.duplicate_fingerprint !== fingerprint) {
        throw new PropertyImportError("DUPLICATE_CHANGED", `The possible duplicate for row ${rowNumber} has changed. Review it again.`, 409);
      }
      if (row.duplicate_approved_fingerprint !== fingerprint) approveIds.push(row.id);
    }
    const withdrawIds = request.withdraw.map(reviewable)
      .filter((row) => row.duplicate_approved_fingerprint !== null)
      .map((row) => row.id as string);

    if (approveIds.length > 0) {
      await client.query(
        `UPDATE property_import_rows
         SET duplicate_approved_at = clock_timestamp(), duplicate_approved_by = $2,
             duplicate_approved_fingerprint = duplicate_fingerprint, updated_at = clock_timestamp()
         WHERE id = ANY($1::uuid[])`,
        [approveIds, userId]
      );
      await auditRows(client, userId, "property_import_duplicate_approved", approveIds);
    }
    if (withdrawIds.length > 0) {
      await client.query(
        `UPDATE property_import_rows
         SET duplicate_approved_at = NULL, duplicate_approved_by = NULL,
             duplicate_approved_fingerprint = NULL, updated_at = clock_timestamp()
         WHERE id = ANY($1::uuid[])`,
        [withdrawIds]
      );
      await auditRows(client, userId, "property_import_duplicate_approval_withdrawn", withdrawIds);
    }
    await completeIfSettled(client, userId, batch);
  });
  return getImportBatch(hostProfileId, batchId);
}

async function auditRows(client: Queryable, userId: string, action: string, rowIds: string[]) {
  await client.query(
    `INSERT INTO audit_log (actor_user_id, action, object_type, object_id, new_state)
     SELECT $1::uuid, $2::text, 'property_import_row', r.id, jsonb_build_object(
       'batchId', r.batch_id, 'rowNumber', r.row_number,
       'fingerprint', r.duplicate_fingerprint, 'matches', r.duplicate_matches)
     FROM property_import_rows r WHERE r.id = ANY($3::uuid[])`,
    [userId, action, rowIds]
  );
}

async function startImport(hostProfileId: string, userId: string, batchId: string, request: RunRequest) {
  await withTransaction(async (client) => {
    const batch = await lockBatch(client, hostProfileId, batchId);

    if (request.retryFailed) {
      // A duplicate stays a duplicate: without a standing approval it is not pending.
      const retried = await client.query(
        `UPDATE property_import_rows
         SET status = CASE WHEN duplicate_fingerprint IS NULL THEN 'ready' ELSE 'duplicate' END,
             updated_at = clock_timestamp()
         WHERE batch_id = $1 AND status = 'failed' RETURNING row_number`,
        [batchId]
      );
      if (retried.rows.length > 0) {
        await audit(client, userId, "property_import_retry_requested", "property_import_batch", batchId, null, {
          rowNumbers: retried.rows.map((row) => row.row_number).sort((a, b) => a - b),
        });
      }
    }

    if ((await pendingCount(client, batchId)) === 0) {
      if (batch.status === "previewed") {
        throw new PropertyImportError("NOTHING_TO_IMPORT", "There are no rows ready to import.", 409);
      }
      // Recovers an unfinished batch; a replay of a finished one changes nothing.
      await completeIfSettled(client, userId, batch);
      return;
    }
    if (batch.status !== "importing") {
      await client.query(
        `UPDATE property_import_batches
         SET status = 'importing', completed_at = NULL,
             import_started_at = COALESCE(import_started_at, clock_timestamp())
         WHERE id = $1`,
        [batchId]
      );
      await audit(client, userId, "property_import_started", "property_import_batch", batchId,
        { status: batch.status }, { status: "importing" });
    }
  });
}

/**
 * The property, the row outcome, the audit entry and any batch completion
 * commit together, so a row is never both created and still pending.
 */
async function importRow(hostProfileId: string, userId: string, batchId: string, rowId: string) {
  await withTransaction(async (client) => {
    const batch = await lockBatch(client, hostProfileId, batchId);
    if (batch.status !== "importing") return;
    const result = await client.query(
      `SELECT row_number, external_reference, property_input, duplicate_approved_fingerprint
       FROM property_import_rows
       WHERE id = $1 AND batch_id = $2 AND ${PENDING}
       FOR UPDATE`,
      [rowId, batchId]
    );
    const row = result.rows[0];
    if (!row) return; // Another request already settled this row.

    // Re-checked against today's rules, not only those at preview time.
    const input = createPropertySchema.parse(row.property_input);
    const duplicate = findDuplicates(row.property_input, row.external_reference, [
      ...(await propertyTargets(client, hostProfileId, batchId)),
      ...(await earlierRowTargets(client, batchId, row.row_number)),
    ]);
    // An approval covers only the exact matches the host reviewed. If they
    // have since gone, nothing conflicts and the host already chose to import.
    if (duplicate && duplicate.fingerprint !== row.duplicate_approved_fingerprint) {
      await client.query(
        `UPDATE property_import_rows
         SET status = 'duplicate', duplicate_reason = $2, duplicate_property_id = $3,
             duplicate_row_number = $4, duplicate_matches = $5::jsonb, duplicate_fingerprint = $6,
             duplicate_approved_at = NULL, duplicate_approved_by = NULL,
             duplicate_approved_fingerprint = NULL, errors = '[]'::jsonb, updated_at = clock_timestamp()
         WHERE id = $1`,
        [rowId, duplicate.reason, duplicate.propertyId, duplicate.rowNumber,
         JSON.stringify(duplicate.matches), duplicate.fingerprint]
      );
      await audit(client, userId,
        row.duplicate_approved_fingerprint ? "property_import_duplicate_approval_invalidated" : "property_import_row_duplicate",
        "property_import_row", rowId, { approvedFingerprint: row.duplicate_approved_fingerprint },
        { batchId, rowNumber: row.row_number, fingerprint: duplicate.fingerprint, matches: duplicate.matches });
      await completeIfSettled(client, userId, batch);
      return;
    }

    const propertyId = await createPropertyForHost(hostProfileId, { ...input, status: "draft" }, client);
    await client.query(
      `UPDATE property_import_rows
       SET status = 'imported', property_id = $2, errors = '[]'::jsonb,
           attempt_count = attempt_count + 1, imported_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE id = $1`,
      [rowId, propertyId]
    );
    await audit(client, userId, "property_imported", "property", propertyId, null, {
      status: "draft", batchId, rowId, rowNumber: row.row_number,
      externalReference: row.external_reference,
      approvedFingerprint: row.duplicate_approved_fingerprint,
      matchesAtImport: duplicate?.matches.total ?? 0,
    });
    await completeIfSettled(client, userId, batch);
  });
}

/** Never overwrites a settled row: after an ambiguous commit, "imported" wins. */
async function recordRowFailure(hostProfileId: string, userId: string, batchId: string, rowId: string, errorCode: string) {
  await withTransaction(async (client) => {
    const batch = await lockBatch(client, hostProfileId, batchId, SHORT_WAIT_MS);
    if (batch.status !== "importing") return;
    const errors: RowError[] = [{ field: null, message: "This row could not be imported. Retry it, or correct it and upload again." }];
    const result = await client.query(
      `UPDATE property_import_rows
       SET status = 'failed', errors = $3::jsonb, attempt_count = attempt_count + 1, updated_at = clock_timestamp()
       WHERE id = $1 AND batch_id = $2 AND ${PENDING}
       RETURNING row_number, attempt_count`,
      [rowId, batchId, JSON.stringify(errors)]
    );
    if (!result.rows[0]) return;
    await audit(client, userId, "property_import_row_failed", "property_import_row", rowId, null, {
      batchId, rowNumber: result.rows[0].row_number, attempt: result.rows[0].attempt_count, errorCode,
    });
    await completeIfSettled(client, userId, batch);
  });
}

async function importRowOrRecordFailure(hostProfileId: string, userId: string, batchId: string, rowId: string) {
  try {
    await importRow(hostProfileId, userId, batchId, rowId);
  } catch (error) {
    if (isBusy(error)) throw error;
    // Codes only: database error details can contain property addresses.
    const errorCode = String((error as { code?: string })?.code ?? (error as Error)?.name ?? "unknown");
    console.error("[HOST property import row]", batchId, rowId, errorCode);
    await recordRowFailure(hostProfileId, userId, batchId, rowId, errorCode);
  }
}

/**
 * Safe to repeat: settled rows are never processed twice. If another change
 * holds the host's lock, stops with the remaining rows still pending, and
 * reports being busy only when this request settled nothing.
 */
export async function runImport(hostProfileId: string, userId: string, batchId: string, request: RunRequest) {
  await startImport(hostProfileId, userId, batchId, request);

  const pending = await db.query(
    `SELECT id FROM property_import_rows WHERE batch_id = $1 AND ${PENDING} ORDER BY row_number LIMIT $2`,
    [batchId, IMPORT_CHUNK_SIZE]
  );
  for (const [settled, { id }] of pending.rows.entries()) {
    try {
      await importRowOrRecordFailure(hostProfileId, userId, batchId, id);
    } catch (error) {
      if (!isBusy(error) || settled === 0) throw error;
      break;
    }
  }
  return getImportBatch(hostProfileId, batchId);
}

const BATCH_COLUMNS = `
  b.id, b.file_name AS "fileName", b.status, b.total_rows AS "totalRows",
  b.column_mapping AS "columnMapping", b.ignored_columns AS "ignoredColumns",
  b.created_at AS "createdAt", b.completed_at AS "completedAt",
  jsonb_build_object(
    'ready', COUNT(*) FILTER (WHERE r.status = 'ready'),
    'invalid', COUNT(*) FILTER (WHERE r.status = 'invalid'),
    'duplicate', COUNT(*) FILTER (WHERE r.status = 'duplicate'),
    'imported', COUNT(*) FILTER (WHERE r.status = 'imported'),
    'failed', COUNT(*) FILTER (WHERE r.status = 'failed'),
    'pending', COUNT(*) FILTER (WHERE r.status = 'ready'
      OR (r.status = 'duplicate' AND r.duplicate_approved_at IS NOT NULL))
  ) AS counts`;

export async function listImportBatches(hostProfileId: string) {
  const result = await db.query(
    `SELECT ${BATCH_COLUMNS}
     FROM property_import_batches b JOIN property_import_rows r ON r.batch_id = b.id
     WHERE b.host_profile_id = $1
     GROUP BY b.id ORDER BY b.created_at DESC LIMIT 20`,
    [hostProfileId]
  );
  return result.rows;
}

export async function getImportBatch(hostProfileId: string, batchId: string) {
  const batch = await db.query(
    `SELECT ${BATCH_COLUMNS}
     FROM property_import_batches b JOIN property_import_rows r ON r.batch_id = b.id
     WHERE b.id = $1 AND b.host_profile_id = $2
     GROUP BY b.id`,
    [batchId, hostProfileId]
  );
  if (!batch.rows[0]) throw new PropertyImportError("IMPORT_NOT_FOUND", "Import not found.", 404);
  const rows = await db.query(
    `SELECT r.row_number AS "rowNumber", r.external_reference AS "externalReference",
            r.source_values AS "sourceValues", r.property_input AS "propertyInput", r.status, r.errors,
            r.duplicate_reason AS "duplicateReason", r.duplicate_matches AS "duplicateMatches",
            r.duplicate_fingerprint AS "duplicateFingerprint",
            r.duplicate_approved_fingerprint IS NOT NULL AS "duplicateApproved",
            r.attempt_count AS "attemptCount", r.property_id AS "propertyId"
     FROM property_import_rows r
     WHERE r.batch_id = $1 ORDER BY r.row_number`,
    [batchId]
  );
  return { ...batch.rows[0], rows: rows.rows };
}
