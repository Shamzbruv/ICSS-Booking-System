// Separate from public tenant media. Neither responses nor photos are exposed via the public API.
async function migrateBookingIntake(client) {
    const schema = `
        CREATE TABLE IF NOT EXISTS booking_intake_forms (
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            scope TEXT NOT NULL CHECK (length(scope) <= 36),
            definition JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (tenant_id, scope)
        );
        CREATE TABLE IF NOT EXISTS booking_intake_submissions (
            booking_id UUID PRIMARY KEY REFERENCES bookings(id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            submission JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS booking_intake_photos (
            id UUID PRIMARY KEY,
            booking_id UUID NOT NULL REFERENCES booking_intake_submissions(booking_id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            filename TEXT NOT NULL,
            data BYTEA NOT NULL,
            size_bytes INTEGER NOT NULL CHECK (size_bytes > 0)
        );
        CREATE INDEX IF NOT EXISTS booking_intake_submissions_tenant_idx ON booking_intake_submissions(tenant_id);
        CREATE INDEX IF NOT EXISTS booking_intake_photos_tenant_idx ON booking_intake_photos(tenant_id);
        ALTER TABLE booking_intake_forms ENABLE ROW LEVEL SECURITY;
        ALTER TABLE booking_intake_submissions ENABLE ROW LEVEL SECURITY;
        ALTER TABLE booking_intake_photos ENABLE ROW LEVEL SECURITY;
    `;
    for (const statement of schema.split(';').filter(part => part.trim())) await client.query(statement);
}
module.exports = { migrateBookingIntake };
