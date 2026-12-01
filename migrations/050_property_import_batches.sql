-- Host-scoped CSV portfolio imports. A batch is a saved preview; creating
-- properties is a separate, explicit step. Import never publishes a listing.
-- Only mapped source cells are retained; the uploaded file itself is not.
CREATE TABLE property_import_batches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    host_profile_id UUID NOT NULL REFERENCES host_profiles(id),
    created_by_user_id UUID NOT NULL REFERENCES users(id),
    client_request_id UUID NOT NULL,
    request_sha256 TEXT NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
    file_name TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
    file_sha256 TEXT NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    column_mapping JSONB NOT NULL,
    ignored_columns JSONB NOT NULL,
    total_rows INTEGER NOT NULL CHECK (total_rows > 0),
    status TEXT NOT NULL DEFAULT 'previewed'
        CHECK (status IN ('previewed', 'importing', 'completed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    import_started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    CONSTRAINT property_import_batches_request_key
        UNIQUE (host_profile_id, client_request_id),
    CONSTRAINT property_import_batches_lifecycle_check CHECK (
        (status = 'previewed' AND import_started_at IS NULL AND completed_at IS NULL)
        OR (status = 'importing' AND import_started_at IS NOT NULL AND completed_at IS NULL)
        OR (status = 'completed' AND import_started_at IS NOT NULL AND completed_at IS NOT NULL)
    )
);

CREATE INDEX idx_property_import_batches_host
    ON property_import_batches (host_profile_id, created_at DESC);

CREATE TABLE property_import_rows (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id UUID NOT NULL REFERENCES property_import_batches(id),
    row_number INTEGER NOT NULL CHECK (row_number > 1),
    external_reference TEXT,
    source_values JSONB NOT NULL,
    property_input JSONB,
    status TEXT NOT NULL
        CHECK (status IN ('ready', 'invalid', 'duplicate', 'imported', 'failed')),
    errors JSONB NOT NULL DEFAULT '[]'::jsonb,
    duplicate_reason TEXT
        CHECK (duplicate_reason IN ('external_reference', 'name_and_location')),
    duplicate_property_id UUID REFERENCES properties(id) ON DELETE SET NULL,
    duplicate_row_number INTEGER,
    duplicate_matches JSONB,
    -- Covers the row's content and every current match.
    duplicate_fingerprint TEXT,
    duplicate_approved_fingerprint TEXT,
    duplicate_approved_at TIMESTAMPTZ,
    duplicate_approved_by UUID REFERENCES users(id),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    property_id UUID UNIQUE REFERENCES properties(id) ON DELETE SET NULL,
    imported_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT property_import_rows_number_key UNIQUE (batch_id, row_number),
    CONSTRAINT property_import_rows_input_check
        CHECK ((status = 'invalid') = (property_input IS NULL)),
    CONSTRAINT property_import_rows_duplicate_check
        CHECK (status <> 'duplicate' OR (
            duplicate_reason IS NOT NULL
            AND duplicate_fingerprint IS NOT NULL
            AND duplicate_matches IS NOT NULL
        )),
    CONSTRAINT property_import_rows_approval_check
        CHECK ((duplicate_approved_at IS NULL) = (duplicate_approved_by IS NULL)),
    CONSTRAINT property_import_rows_approval_fingerprint_check
        CHECK ((duplicate_approved_at IS NULL) = (duplicate_approved_fingerprint IS NULL)),
    -- An approval can only ever be for the match currently recorded.
    CONSTRAINT property_import_rows_approval_match_check
        CHECK (duplicate_approved_fingerprint = duplicate_fingerprint),
    -- property_id may later become NULL if the property is deleted.
    CONSTRAINT property_import_rows_imported_check CHECK (
        (status = 'imported') = (imported_at IS NOT NULL)
        AND (property_id IS NULL OR status = 'imported')
    )
);

CREATE INDEX idx_property_import_rows_status
    ON property_import_rows (batch_id, status, row_number);
