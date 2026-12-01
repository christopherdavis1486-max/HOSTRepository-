import { hostImportRoute, importResponse } from "@/lib/hosts/propertyImportRoutes";
import { updateApprovals, updateApprovalsSchema } from "@/lib/hosts/propertyImports";

/** Approves or withdraws individual duplicate rows. Never imports anything. */
export const POST = hostImportRoute(async ({ hostProfileId, userId }, request, batchId) => {
  const input = updateApprovalsSchema.parse(await request.json().catch(() => null));
  return importResponse({ import: await updateApprovals(hostProfileId, userId, batchId, input) });
}, true);
