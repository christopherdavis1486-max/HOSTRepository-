import { db, withTransaction } from "../db";
import crypto from "crypto";
import type { Pool, PoolClient } from "pg";
import {
  assertPropertyCanPublish,
  CompliancePublishError,
} from "../compliance/propertyCompliance";
import { HostPropertiesBusyError, lockHostProperties } from "./hostPropertyLock";

const PROPERTY_LOCK_WAIT_MS = 5_000;

/**
 * Pass a transaction client to make creation atomic with the caller's writes.
 * That caller must already hold the host's property lock.
 */
type QueryExecutor = Pick<Pool | PoolClient, "query">;

function generateSlug(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

  const suffix = crypto.randomBytes(3).toString("hex");

  return `${base || "property"}-${suffix}`;
}

export type PropertyInput = {
  name?: string;
  propertyType?: string;
  description?: string;
  city?: string;
  district?: string;
  countryCode?: string;
  maxGuests?: number;
  bedrooms?: number;
  bathrooms?: number;
  nightlyPrice?: number;
  cleaningFee?: number;
  currency?: string;
  minStayNights?: number;
  maxStayNights?: number;
  cancellationPolicyId?: string | null;
  addressLine1?: string;
  addressLine2?: string;
  postalTown?: string;
  county?: string;
  postcode?: string;
  latitude?: number | null;
  longitude?: number | null;
  checkInTime?: string;
  checkOutTime?: string;
  houseRules?: string;
  status?: string;
  amenityIds?: string[];
};

export async function listAllAmenities() {
  const result = await db.query(
    `SELECT id, name, slug FROM amenities ORDER BY name`
  );

  return result.rows;
}

export async function listStandardCancellationPolicies() {
  const result = await db.query(`
    SELECT id, name, description, rules
    FROM (
      SELECT id, name, description, rules,
             ROW_NUMBER() OVER (
               PARTITION BY LOWER(name)
               ORDER BY created_at, id
             ) AS duplicate_rank
      FROM cancellation_policies
      WHERE LOWER(name) IN ('flexible', 'moderate', 'strict')
    ) policies
    WHERE duplicate_rank = 1
    ORDER BY CASE LOWER(name)
      WHEN 'flexible' THEN 1
      WHEN 'moderate' THEN 2
      WHEN 'strict' THEN 3
    END
  `);

  return result.rows;
}

async function getAmenitiesForProperty(propertyId: string) {
  const result = await db.query(
    `SELECT a.id, a.name, a.slug
     FROM property_amenities pa
     JOIN amenities a ON a.id = pa.amenity_id
     WHERE pa.property_id = $1
     ORDER BY a.name`,
    [propertyId]
  );

  return result.rows;
}

async function setPropertyAmenities(
  propertyId: string,
  amenityIds: string[],
  executor: QueryExecutor
) {
  await executor.query(
    `DELETE FROM property_amenities WHERE property_id = $1`,
    [propertyId]
  );

  for (const amenityId of amenityIds) {
    await executor.query(
      `INSERT INTO property_amenities (property_id, amenity_id)
       VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [propertyId, amenityId]
    );
  }
}

export async function createPropertyForHost(
  hostProfileId: string,
  input: PropertyInput,
  executor?: QueryExecutor
): Promise<string> {
  if (input.status === "published") {
    throw new CompliancePublishError();
  }

  if (!executor) {
    return withTransaction(async (client) => {
      if (!(await lockHostProperties(client, hostProfileId, PROPERTY_LOCK_WAIT_MS))) {
        throw new HostPropertiesBusyError();
      }
      return createPropertyForHost(hostProfileId, input, client);
    });
  }

  const slug = generateSlug(input.name ?? "property");

  const result = await executor.query(
    `INSERT INTO properties
       (host_id, name, slug, property_type, description, city, district,
        country_code, max_guests, bedrooms, bathrooms, nightly_price,
        cleaning_fee, currency, min_stay_nights, max_stay_nights,
        cancellation_policy_id, address_line_1, address_line_2,
        postal_town, county, postcode, private_location, check_in_time,
        check_out_time, house_rules, status)
     VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
       COALESCE($13, 0), $14, COALESCE($15, 1),
       COALESCE($16, 365), $17, $18, $19, $20, $21, $22,
       CASE
         WHEN $23::double precision IS NULL
           OR $24::double precision IS NULL
         THEN NULL
         ELSE ST_SetSRID(ST_MakePoint($24, $23), 4326)
       END,
       COALESCE($25::time, '15:00'),
       COALESCE($26::time, '11:00'),
       $27,
       COALESCE($28, 'draft')
     )
     RETURNING id`,
    [
      hostProfileId,
      input.name,
      slug,
      input.propertyType ?? null,
      input.description ?? null,
      input.city,
      input.district ?? null,
      input.countryCode?.toUpperCase() ?? null,
      input.maxGuests,
      input.bedrooms,
      input.bathrooms,
      input.nightlyPrice,
      input.cleaningFee ?? null,
      input.currency?.toUpperCase() ?? "GBP",
      input.minStayNights ?? null,
      input.maxStayNights ?? null,
      input.cancellationPolicyId ?? null,
      input.addressLine1 ?? null,
      input.addressLine2 ?? null,
      input.postalTown ?? null,
      input.county ?? null,
      input.postcode?.toUpperCase() ?? null,
      input.latitude ?? null,
      input.longitude ?? null,
      input.checkInTime ?? null,
      input.checkOutTime ?? null,
      input.houseRules ?? null,
      input.status ?? null,
    ]
  );

  const propertyId = result.rows[0].id;

  if (input.amenityIds && input.amenityIds.length > 0) {
    await setPropertyAmenities(propertyId, input.amenityIds, executor);
  }

  return propertyId as string;
}

/** The listing was ready until this request's own edits: say what to do next. */
function explainUnreviewedEdits(error: CompliancePublishError) {
  const { missing } = error.report;
  if (!missing.some((check) => check.key === "pilotReview")) return error;

  const others = missing.filter((check) => check.key !== "pilotReview").map((check) => check.label);
  error.message =
    "Your changes need a HOST review before this listing can be published, so nothing was saved. " +
    "Set the status to Draft and save your changes, then publish once HOST has approved them." +
    (others.length > 0 ? ` Your changes also leave these requirements incomplete: ${others.join(", ")}.` : "");
  return error;
}

export async function updatePropertyForHost(
  propertyId: string,
  input: PropertyInput
) {
  if (input.status === "published") {
    const currentStatus = await db.query<{ status: string }>(
      `SELECT status FROM properties WHERE id = $1`,
      [propertyId]
    );

    if (
      currentStatus.rows[0]?.status !==
      "published"
    ) {
      await assertPropertyCanPublish(propertyId);
    }
  }

  const fieldMap: Record<string, unknown> = {
    name: input.name,
    property_type: input.propertyType,
    description: input.description,
    city: input.city,
    district: input.district,
    country_code: input.countryCode?.toUpperCase(),
    max_guests: input.maxGuests,
    bedrooms: input.bedrooms,
    bathrooms: input.bathrooms,
    nightly_price: input.nightlyPrice,
    cleaning_fee: input.cleaningFee,
    currency: input.currency?.toUpperCase(),
    min_stay_nights: input.minStayNights,
    max_stay_nights: input.maxStayNights,
    cancellation_policy_id: input.cancellationPolicyId,
    address_line_1: input.addressLine1,
    address_line_2: input.addressLine2,
    postal_town: input.postalTown,
    county: input.county,
    postcode: input.postcode?.toUpperCase(),
    check_in_time: input.checkInTime,
    check_out_time: input.checkOutTime,
    house_rules: input.houseRules,
    status: input.status,
  };

  const setClauses: string[] = [];
  const values: unknown[] = [];

  for (const [column, value] of Object.entries(fieldMap)) {
    if (value === undefined) continue;

    values.push(value);
    // The edit page submits "" for an empty optional field. When publishing a
    // draft that is not an edit, so it must not undo the review of unchanged
    // content.
    setClauses.push(
      input.status === "published" && value === ""
        ? `${column} = CASE WHEN status <> 'published' AND ${column} IS NULL THEN NULL ELSE $${values.length} END`
        : `${column} = $${values.length}`
    );
  }

  const locationWasSubmitted =
    input.latitude !== undefined ||
    input.longitude !== undefined;

  if (locationWasSubmitted) {
    values.push(input.latitude ?? null);
    const latitudeIndex = values.length;

    values.push(input.longitude ?? null);
    const longitudeIndex = values.length;

    setClauses.push(
      `private_location = CASE
         WHEN $${latitudeIndex}::double precision IS NULL
           OR $${longitudeIndex}::double precision IS NULL
         THEN NULL
         ELSE ST_SetSRID(
           ST_MakePoint(
             $${longitudeIndex},
             $${latitudeIndex}
           ),
           4326
         )
       END`
    );
  }

  await withTransaction(async (client) => {
    // The property's own host: an admin may be the one editing.
    const owner = await client.query(
      `SELECT host_id FROM properties WHERE id = $1`,
      [propertyId]
    );

    if (
      owner.rows[0] &&
      !(await lockHostProperties(client, owner.rows[0].host_id, PROPERTY_LOCK_WAIT_MS))
    ) {
      throw new HostPropertiesBusyError();
    }

    let publishing = false;

    if (input.status === "published") {
      // The check above only fails early. This one decides: the property may
      // have changed during the wait, and the row lock keeps listing,
      // compliance, review, image and room changes out until this commits.
      const current = await client.query<{ status: string }>(
        `SELECT status FROM properties WHERE id = $1 FOR UPDATE`,
        [propertyId]
      );

      if (current.rows[0]?.status !== "published") {
        publishing = true;
        await assertPropertyCanPublish(propertyId, client);
      }
    }

    if (setClauses.length > 0) {
      values.push(propertyId);

      await client.query(
        `UPDATE properties
         SET ${setClauses.join(", ")}, updated_at = NOW()
         WHERE id = $${values.length}`,
        values
      );
    }

    if (input.amenityIds !== undefined) {
      await setPropertyAmenities(propertyId, input.amenityIds, client);
    }

    if (publishing) {
      // Edits in this request can make the listing incomplete or reset its
      // review, so what was just saved must be ready too. Otherwise nothing
      // in this request is kept.
      try {
        await assertPropertyCanPublish(propertyId, client);
      } catch (error) {
        throw error instanceof CompliancePublishError ? explainUnreviewedEdits(error) : error;
      }
    }
  });
}

export async function listPropertiesForHost(
  hostProfileId: string
) {
  const result = await db.query(
    `SELECT p.id, p.name, p.slug, p.city, p.district,
            p.property_type, p.status, p.currency,
            p.nightly_price, p.max_guests, p.bedrooms,
            p.bathrooms,
            (
              SELECT COUNT(*)
              FROM bookings b
              WHERE b.property_id = p.id
                AND b.status IN ('confirmed', 'pending_payment')
                AND b.check_in >= CURRENT_DATE
            ) AS upcoming_booking_count
     FROM properties p
     WHERE p.host_id = $1
     ORDER BY p.created_at DESC`,
    [hostProfileId]
  );

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    city: row.city,
    district: row.district,
    propertyType: row.property_type,
    status: row.status,
    currency: row.currency,
    nightlyPrice: row.nightly_price,
    maxGuests: row.max_guests,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    upcomingBookingCount: Number(row.upcoming_booking_count),
  }));
}

export async function getHostPropertyDetail(
  propertyId: string
) {
  const result = await db.query(
    `SELECT p.id, p.name, p.slug, p.description, p.city,
            p.district, p.country_code, p.property_type,
            p.status, p.currency, p.nightly_price,
            p.cleaning_fee, p.max_guests, p.bedrooms,
            p.bathrooms, p.min_stay_nights,
            p.max_stay_nights, p.cancellation_policy_id,
            p.address_line_1, p.address_line_2,
            p.postal_town, p.county, p.postcode,
            ST_Y(p.private_location) AS latitude,
            ST_X(p.private_location) AS longitude,
            p.check_in_time, p.check_out_time,
            p.house_rules, p.compliance_status,
            cp.name AS cancellation_policy_name,
            cp.description AS cancellation_policy_description,
            cp.rules AS cancellation_policy_rules
     FROM properties p
     LEFT JOIN cancellation_policies cp
       ON cp.id = p.cancellation_policy_id
     WHERE p.id = $1`,
    [propertyId]
  );

  if (result.rows.length === 0) {
    return null;
  }

  const row = result.rows[0];
  const amenities = await getAmenitiesForProperty(propertyId);

  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    city: row.city,
    district: row.district,
    countryCode: row.country_code,
    propertyType: row.property_type,
    status: row.status,
    currency: row.currency,
    nightlyPrice: row.nightly_price,
    cleaningFee: row.cleaning_fee,
    maxGuests: row.max_guests,
    bedrooms: row.bedrooms,
    bathrooms: row.bathrooms,
    minStayNights: row.min_stay_nights,
    maxStayNights: row.max_stay_nights,
    cancellationPolicyId: row.cancellation_policy_id,
    addressLine1: row.address_line_1,
    addressLine2: row.address_line_2,
    postalTown: row.postal_town,
    county: row.county,
    postcode: row.postcode,
    latitude:
      row.latitude === null ? null : Number(row.latitude),
    longitude:
      row.longitude === null ? null : Number(row.longitude),
    checkInTime: row.check_in_time,
    checkOutTime: row.check_out_time,
    houseRules: row.house_rules,
    complianceStatus: row.compliance_status,
    amenities,
    cancellationPolicy: row.cancellation_policy_name
      ? {
          name: row.cancellation_policy_name,
          description: row.cancellation_policy_description,
          rules: row.cancellation_policy_rules,
        }
      : null,
  };
}