import { hostImportRoute, importResponse } from "@/lib/hosts/propertyImportRoutes";
import {
  createImportPreview, getImportBatch, listImportBatches, previewImportSchema, PropertyImportError,
} from "@/lib/hosts/propertyImports";

const MAX_REQUEST_BYTES = 3_000_000;

export const GET = hostImportRoute(async ({ hostProfileId }) =>
  importResponse({ imports: await listImportBatches(hostProfileId) }), false);

/** Validates and saves a preview. Creates no properties. */
export const POST = hostImportRoute(async ({ hostProfileId, userId }, request) => {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_REQUEST_BYTES) {
    throw new PropertyImportError("FILE_TOO_LARGE", "The file is larger than 1 MB.", 413);
  }
  const input = previewImportSchema.parse(await request.json().catch(() => null));
  const batchId = await createImportPreview(hostProfileId, userId, input);
  return importResponse({ import: await getImportBatch(hostProfileId, batchId) }, 201);
}, false);
