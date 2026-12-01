import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRole, AuthError } from "../auth/session";
import { validationErrorResponse } from "../validation/schemas";
import { PropertyImportError } from "./propertyImports";

type Host = { hostProfileId: string; userId: string };

/**
 * Same boundary as app/api/host/properties/route.ts: the host is always the
 * session's own profile, never a value from the request, path or file.
 */
export function hostImportRoute(
  work: (host: Host, request: NextRequest, batchId: string) => Promise<NextResponse>,
  scopedToBatch: boolean
) {
  return async (request: NextRequest, context: { params: Promise<{ batchId?: string }> }) => {
    try {
      const session = await requireRole("host");
      if (!session.user.hostProfileId) {
        return importError("NO_HOST_PROFILE", "No host profile found for this account.", 400);
      }
      let batchId = "";
      if (scopedToBatch) {
        const parsed = z.string().uuid().safeParse((await context.params).batchId);
        if (!parsed.success) return importError("IMPORT_NOT_FOUND", "Import not found.", 404);
        batchId = parsed.data;
      }
      return await work({ hostProfileId: session.user.hostProfileId, userId: session.user.id }, request, batchId);
    } catch (error) {
      if (error instanceof AuthError) return importError("UNAUTHORIZED", error.message, error.status);
      if (error instanceof PropertyImportError) return importError(error.code, error.message, error.status);
      if (error instanceof z.ZodError) return NextResponse.json(validationErrorResponse(error), { status: 400 });
      console.error("[HOST property imports]", (error as { code?: string })?.code ?? (error as Error)?.name);
      return importError("IMPORT_FAILED", "Unable to process the import. It is safe to try again.", 500);
    }
  };
}

export function importResponse(body: Record<string, unknown>, status = 200) {
  return NextResponse.json({ success: true, ...body }, { status, headers: { "Cache-Control": "private, no-store" } });
}

function importError(code: string, message: string, status: number) {
  return NextResponse.json({ success: false, error: { code, message } }, { status, headers: { "Cache-Control": "private, no-store" } });
}
