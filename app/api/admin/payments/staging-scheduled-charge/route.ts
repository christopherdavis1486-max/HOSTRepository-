import { NextRequest, NextResponse } from "next/server";
import { requirePermission } from "@/lib/auth/permissions";
import { AuthError } from "@/lib/auth/session";
import { db } from "@/lib/db";
import {
  STAGING_SCHEDULED_CHARGE_TEST_BOOKING_ID,
  attemptScheduledCharge,
  findBookingsDueForScheduledCharge,
} from "@/lib/payments/scheduledCharges";

export const runtime = "nodejs";
export const maxDuration = 90;

const STAGING_ORIGIN =
  "https://host-git-host-staging-preview-host-team1.vercel.app";
const BOOKING_ID = STAGING_SCHEDULED_CHARGE_TEST_BOOKING_ID;

function reply(body: unknown, status: number) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function POST(request: NextRequest) {
  if (
    process.env.VERCEL_ENV !== "preview" ||
    process.env.VERCEL_GIT_COMMIT_REF !== "host-staging-preview" ||
    process.env.HOST_STAGING_ACCEPTANCE_MODE !== "scheduled_charge_test" ||
    !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") ||
    process.env.ENABLE_DELAYED_CHARGE_BOOKINGS !== "true" ||
    process.env.ENABLE_AUTOMATED_OFFSESSION_CHARGING !== "true"
  ) {
    return reply({ success: false, error: { code: "NOT_AVAILABLE" } }, 404);
  }

  if (
    request.nextUrl.origin !== STAGING_ORIGIN ||
    request.headers.get("origin") !== STAGING_ORIGIN
  ) {
    return reply({ success: false, error: { code: "INVALID_ORIGIN" } }, 403);
  }

  try {
    const session = await requirePermission("refunds", "write");

    if (!request.headers.get("content-type")?.startsWith("application/json")) {
      return reply({ success: false, error: { code: "INVALID_REQUEST" } }, 400);
    }

    const body = await request.json().catch(() => null);
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).length !== 0
    ) {
      return reply({ success: false, error: { code: "INVALID_REQUEST" } }, 400);
    }

    await db.query(
      "INSERT INTO audit_log(actor_user_id,action,object_type,object_id,new_state) " +
        "VALUES($1,'staging_scheduled_charge_requested','booking',$2,$3::jsonb)",
      [
        session.user.id,
        BOOKING_ID,
        JSON.stringify({ environment: "preview", acceptanceMode: "scheduled_charge_test" }),
      ]
    );

    const dueBookingIds = await findBookingsDueForScheduledCharge();
    if (!dueBookingIds.includes(BOOKING_ID)) {
      return reply(
        { success: false, error: { code: "NOT_DUE" }, bookingId: BOOKING_ID },
        409
      );
    }

    const price = await db.query(
      "SELECT guest_total_minor, currency " +
        "FROM booking_price_components WHERE booking_id = $1",
      [BOOKING_ID]
    );

    if (price.rows.length !== 1) {
      return reply(
        { success: false, error: { code: "PRICE_NOT_FOUND" }, bookingId: BOOKING_ID },
        409
      );
    }

    const result = await attemptScheduledCharge(
      BOOKING_ID,
      price.rows[0].guest_total_minor,
      price.rows[0].currency
    );

    return reply({ bookingId: BOOKING_ID, ...result }, result.attempted ? 200 : 409);
  } catch (error) {
    if (error instanceof AuthError) {
      return reply(
        { success: false, error: { code: "UNAUTHORIZED" } },
        error.status
      );
    }

    console.error("[HOST staging scheduled charge] request failed");
    return reply(
      { success: false, error: { code: "CHARGE_REQUIRES_REVIEW" } },
      500
    );
  }
}
