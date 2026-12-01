import { hostImportRoute, importResponse } from "@/lib/hosts/propertyImportRoutes";
import { getImportBatch } from "@/lib/hosts/propertyImports";

export const GET = hostImportRoute(async ({ hostProfileId }, _request, batchId) =>
  importResponse({ import: await getImportBatch(hostProfileId, batchId) }), true);
