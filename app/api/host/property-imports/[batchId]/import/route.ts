import { hostImportRoute, importResponse } from "@/lib/hosts/propertyImportRoutes";
import { runImport, runImportSchema } from "@/lib/hosts/propertyImports";

export const maxDuration = 60;

/** Explicit import step. Processes one chunk; repeat while counts.pending > 0. */
export const POST = hostImportRoute(async ({ hostProfileId, userId }, request, batchId) => {
  const input = runImportSchema.parse(await request.json().catch(() => null));
  return importResponse({ import: await runImport(hostProfileId, userId, batchId, input) });
}, true);
