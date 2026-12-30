/**
 * ICSS Booking System — Database Connection
 * Uses PostgreSQL via the `pg` library with a connection pool.
 * Falls back to a simple SQLite-compatible mode for local dev
 * (set DATABASE_URL=sqlite://./dev.db in .env).
 *
 * All queries are exposed through a unified `query(sql, params)` interface
 * so the database driver can be swapped without touching routes.
 */

require('dotenv').config();
const { Pool } = require('pg');
const { THEME_KEYS } = require('../services/siteConfig');
const { migratePlatformAnnouncements } = require('./platformAnnouncements');
const { migratePatientWorkspace } = require('./patientWorkspace');
const { migrateServiceFollowups } = require('./serviceFollowups');
const { migrateNewsletter } = require('./newsletterSchema');
const { migrateSiteTemplates } = require('./siteTemplates');
const { seedCareerStarters } = require('./careerStarters');

let pool;

function getPool() {
    if (!pool) {
        const connectionString = process.env.DATABASE_URL;

        if (!connectionString) {
            throw new Error(
                'DATABASE_URL environment variable is not set. ' +
                'Add it to your Railway service variables. ' +
                'See .env.example for the expected format.'
            );
        }

        // Log a redacted summary of the target so Railway deploy logs show
        // what database the container is actually trying to reach.
        try {
            const u = new URL(connectionString);
            console.log(
                `🔌 DB target: host=${u.hostname} port=${u.port || 5432} ` +
                `db=${u.pathname.replace('/', '')} ` +
                `ssl=${process.env.NODE_ENV === 'production' ? 'on (rejectUnauthorized=false)' : 'off'}`
            );
        } catch {
            // Malformed DATABASE_URL — let the pool throw a clearer error below
            console.warn('⚠️  DATABASE_URL appears malformed — pool creation will fail.');
        }

        pool = new Pool({
            connectionString,
            ssl: process.env.NODE_ENV === 'production'
                ? { rejectUnauthorized: false }  // Required for Railway/Render/Supabase/Neon
                : false,
            max: 20,
            idleTimeoutMillis: 30000,
            // Raised from 5000 → 15000 ms for production cold-start reliability.
            // A slow initial connection on Railway/Neon should not crash the process.
            connectionTimeoutMillis: 15000,
        });

        pool.on('error', (err) => {
            console.error('❌ Unexpected PostgreSQL pool error:', err.message);
        });
    }
    return pool;
}

/**
 * Execute a SQL query against the PostgreSQL pool.
 * @param {string} sql - Parameterized SQL string (use $1, $2 placeholders)
 * @param {Array}  params - Parameter values
 * @returns {Promise<import('pg').QueryResult>}
 */
async function query(sql, params = []) {
    const client = getPool();
    return client.query(sql, params);
}

/**
 * Execute a series of SQL queries within an ACID transaction.
 * @param {function} callback - Function receiving the connected client
 * @returns {Promise<any>}
 */
async function transaction(callback) {
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Initialize the database — run migrations to create tables if they don't exist.
 * Called once on server boot.
 */
async function initDatabase() {
    // Guard: fail fast with a clear message if DATABASE_URL is missing.
    if (!process.env.DATABASE_URL) {
        throw new Error(
            'STARTUP FAILURE: DATABASE_URL is not set. ' +
            'Configure it in Railway → Service → Variables before deploying.'
        );
    }

    let client;
    try {
        client = await getPool().connect();
        console.log('🔗 Connected to PostgreSQL database.');
        await runMigrations(client);
        await require('./consultations').migrateConsultations(client);
        await require('./customDomainsSchema').migrateCustomDomains(client);
        await require('./maintenance').runDatabaseMaintenance(client);
        console.log('✅ Database schema up to date.');
    } catch (err) {
        // Classify the error so Railway logs are actually readable.
        const msg = err.message || '';
        let diagnosis = 'Unknown error';

        if (msg.includes('connection timeout') || msg.includes('ETIMEDOUT')) {
            diagnosis = 'CONNECTION TIMEOUT — check DATABASE_URL host/port and network access rules (Railway → Networking)';
        } else if (msg.includes('authentication') || msg.includes('password')) {
            diagnosis = 'AUTHENTICATION FAILED — check DATABASE_URL username and password';
        } else if (msg.includes('SSL') || msg.includes('ssl')) {
            diagnosis = 'SSL NEGOTIATION FAILED — database may require sslmode=require, or rejectUnauthorized needs adjustment';
        } else if (msg.includes('ENOTFOUND') || msg.includes('does not exist') || msg.includes('ECONNREFUSED')) {
            diagnosis = 'HOST NOT FOUND / REFUSED — DATABASE_URL hostname may be wrong or DB not running';
        } else if (msg.includes('does not exist')) {
            diagnosis = 'DATABASE DOES NOT EXIST — check the database name in DATABASE_URL';
        }

        console.error(`❌ Database initialization failed [${diagnosis}]:`, msg);
        throw err;
    } finally {
        if (client) client.release();
    }
}

/**
 * Run all schema migrations in sequence.
 * This is a lightweight inline migration runner — for production use,
 * consider migrating to Knex.js migrations for a proper up/down workflow.
 */
async function runMigrations(client) {
    // Enable UUID generation
    await client.query(`CREATE EXTENSION IF NOT EXISTS "pgcrypto"`);

    // ── Plans (reference table, seeded below) ────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS plans (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            price_monthly NUMERIC DEFAULT 0,
            features JSONB DEFAULT '{}',
            limits JSONB DEFAULT '{}'
        )
    `);

    // ── Themes (Industry Starter Kits) ─────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS themes (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            preview_image_url TEXT,
            template_path TEXT,
            visual_config JSONB DEFAULT '{}',
            business_config JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(name)
        )
    `);

    // ── Tenants ───────────────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS tenants (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            slug TEXT UNIQUE NOT NULL,
            name TEXT NOT NULL,
            theme_id UUID REFERENCES themes(id) ON DELETE SET NULL,
            plan_id TEXT REFERENCES plans(id) DEFAULT 'starter',
            features JSONB DEFAULT '{}',
            limits JSONB DEFAULT '{}',
            branding JSONB DEFAULT '{}',
            layout JSONB DEFAULT '[]'::jsonb,
            active BOOLEAN DEFAULT true,
            is_test_account BOOLEAN NOT NULL DEFAULT false,
            default_payment_mode TEXT DEFAULT 'none',
            wipay_enabled BOOLEAN DEFAULT false,
            manual_payment_enabled BOOLEAN DEFAULT false,
            hold_timeout_minutes INTEGER DEFAULT 15,
            bank_transfer_instructions TEXT,
            payment_settings JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // Migration for existing databases
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS layout JSONB DEFAULT '[]'::jsonb`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS default_payment_mode TEXT DEFAULT 'none'`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS wipay_enabled BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS manual_payment_enabled BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS hold_timeout_minutes INTEGER DEFAULT 15`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS bank_transfer_instructions TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS payment_settings JSONB DEFAULT '{}'`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS after_hours_requests_enabled BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS after_hours_fee NUMERIC(12,2) DEFAULT 0`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS after_hours_fee_currency TEXT DEFAULT 'JMD'`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS paypal_payments_enabled BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS paypal_payment_link TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS is_test_account BOOLEAN DEFAULT false`);
    // Admin dashboard color theme. Switching between themes is a testing-account-only
    // feature (see /api/v1/tenants/:slug/admin-theme) so every other tenant stays on 'light'.
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS admin_theme TEXT NOT NULL DEFAULT 'light'`);
    // Keep seeded/demo activity available for QA without polluting production analytics.
    await client.query(`UPDATE tenants SET is_test_account = true WHERE slug = 'icreate-testing-account' AND is_test_account IS DISTINCT FROM true`);

    // ── Tenant Slug History (for redirects) ──────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS tenant_slug_history (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            old_slug TEXT UNIQUE NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Pending Signups & Provisioning Jobs ───────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS pending_signups (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            signup_token TEXT UNIQUE NOT NULL,
            tenant_name TEXT NOT NULL,
            tenant_slug TEXT,
            admin_email TEXT NOT NULL,
            admin_password_hash TEXT NOT NULL,
            theme_id UUID REFERENCES themes(id),
            plan_id TEXT,
            terms_version TEXT,
            terms_accepted_at TIMESTAMPTZ,
            terms_acceptance_ip TEXT,
            terms_acceptance_user_agent TEXT,
            status TEXT DEFAULT 'pending',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            expires_at TIMESTAMPTZ DEFAULT NOW() + INTERVAL '24 hours'
        )
    `);

    await client.query(`
        CREATE TABLE IF NOT EXISTS provisioning_jobs (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            status TEXT DEFAULT 'pending',
            tenant_slug TEXT,
            signup_token TEXT,
            webhook_id TEXT,
            payload JSONB DEFAULT '{}',
            error_message TEXT,
            attempts INTEGER DEFAULT 0,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Idempotency Keys (Webhook duplicate prevention) ───────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS idempotency_keys (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            provider TEXT NOT NULL,
            event_id TEXT NOT NULL,
            payload JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(provider, event_id)
        )
    `);

    // ── Users ─────────────────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS users (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            email TEXT NOT NULL,
            password_hash TEXT,
            name TEXT,
            role TEXT DEFAULT 'customer',
            active BOOLEAN DEFAULT true,
            provider TEXT,
            provider_user_id TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(tenant_id, email)
        )
    `);

    // ── Services / Resource Catalog ───────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS services (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            description TEXT,
            image_url TEXT,
            duration_minutes INT DEFAULT 30,
            buffer_time_minutes INT DEFAULT 0,
            price NUMERIC DEFAULT 0,
            currency TEXT DEFAULT 'JMD',
            payment_mode TEXT DEFAULT 'tenant_default',
            payment_requirement_type TEXT DEFAULT 'none',
            deposit_type TEXT DEFAULT 'percentage',
            deposit_amount NUMERIC DEFAULT 0,
            active BOOLEAN DEFAULT true,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Bookings ──────────────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS bookings (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            service_id UUID REFERENCES services(id) ON DELETE SET NULL,
            name TEXT NOT NULL,
            email TEXT NOT NULL,
            phone TEXT,
            booking_date DATE NOT NULL,
            booking_time TIME NOT NULL,
            start_time TIMESTAMPTZ,
            end_time TIMESTAMPTZ,
            expires_at TIMESTAMPTZ,
            notes TEXT,
            region TEXT DEFAULT 'Jamaica',
            status TEXT DEFAULT 'pending_payment',
            payment_mode TEXT DEFAULT 'none',
            calendar_event_id TEXT,
            sync_status TEXT DEFAULT 'pending',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(tenant_id, start_time, end_time)
        )
    `);

    // Ensure columns exist if table was already created
    try { await client.query(`ALTER TABLE pending_signups ALTER COLUMN tenant_slug DROP NOT NULL`); } catch(e){}
    // Signup preference only. Custom hostname access always requires a separate entitlement.
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS custom_domain_interest BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_interest BOOLEAN NOT NULL DEFAULT FALSE`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS signup_tier TEXT NOT NULL DEFAULT 'standard'`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS paypal_checkout_plan_id TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS paypal_checkout_trial_days INTEGER`);
    // Signups the Platform Owner activated after payment outside PayPal (e.g. a Fygaro subscription link).
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS billing_method TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS manual_payment_reference TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS billing_method TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_domain_included BOOLEAN NOT NULL DEFAULT FALSE`);
    // A bespoke, hand-built home page (server/services/customSites.js) instead of the template website.
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_site_key TEXT`);
    // Wording and photo changes made to a custom home page in the Website Builder (published + draft).
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_site_content JSONB`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS custom_site_draft JSONB`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS admin_owner_name TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS terms_version TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS terms_acceptance_ip TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS terms_acceptance_user_agent TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS paypal_subscription_id TEXT`);
    await client.query(`ALTER TABLE pending_signups ADD COLUMN IF NOT EXISTS payment_verified_at TIMESTAMPTZ`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_signups_paypal_subscription ON pending_signups(paypal_subscription_id) WHERE paypal_subscription_id IS NOT NULL`);
    await client.query(`WITH ranked AS (
        SELECT id,ROW_NUMBER() OVER(PARTITION BY signup_token ORDER BY created_at,id) AS rn
        FROM provisioning_jobs WHERE signup_token IS NOT NULL
    ) UPDATE provisioning_jobs p SET signup_token=NULL,status='superseded',error_message='Superseded by idempotent provisioning migration',updated_at=NOW()
      FROM ranked r WHERE p.id=r.id AND r.rn>1`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_provisioning_jobs_signup ON provisioning_jobs(signup_token) WHERE signup_token IS NOT NULL`);
    await client.query(`CREATE TABLE IF NOT EXISTS email_outbox (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),message_type TEXT NOT NULL,dedupe_key TEXT NOT NULL UNIQUE,
        recipient TEXT NOT NULL,payload JSONB NOT NULL DEFAULT '{}',status TEXT NOT NULL DEFAULT 'pending',
        provider_message_id TEXT,attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at TIMESTAMPTZ DEFAULT NOW(),
        last_error TEXT,sent_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
    try { await client.query(`ALTER TABLE provisioning_jobs ALTER COLUMN tenant_slug DROP NOT NULL`); } catch(e){}
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS subscription_status TEXT DEFAULT 'trial'`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_customer_id TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS theme_id UUID REFERENCES themes(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS paypal_subscription_id TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS paypal_plan_id TEXT`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS feed_token UUID DEFAULT gen_random_uuid()`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS provider TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS provider_user_id TEXT`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS feed_token UUID DEFAULT gen_random_uuid()`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS calendar_event_id TEXT`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS sync_status TEXT DEFAULT 'pending'`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS start_time TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS end_time TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_mode TEXT DEFAULT 'none'`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_after_hours_request BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS after_hours_fee NUMERIC(12,2) DEFAULT 0`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS service_price NUMERIC(12,2)`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS service_currency TEXT`);
    // Group pricing: a service may be priced by the number of people (see services/partyPricing.js).
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS pricing_rules JSONB`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS party_size INTEGER`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS pricing_note TEXT`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN DEFAULT false`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_terms_accepted_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_terms_version TEXT`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_source TEXT NOT NULL DEFAULT 'online'`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS terms_acceptance_method TEXT NOT NULL DEFAULT 'online'`);
    // Customers must accept the platform terms + business booking policy before booking.
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS terms_accepted_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS terms_version TEXT`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_status TEXT DEFAULT 'not_requested'`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_message_sid TEXT`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_sent_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS whatsapp_error TEXT`);
    await client.query(`
        UPDATE bookings b
        SET service_price = s.price,
            service_currency = COALESCE(s.currency, 'JMD')
        FROM services s
        WHERE b.service_id = s.id
          AND (b.service_price IS NULL OR b.service_currency IS NULL)
    `);

    // Indexes for fast overlap checks (Must run after columns are added)
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_tenant_time ON bookings (tenant_id, start_time, end_time)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_status ON bookings (status)`);
    // The original table-level uniqueness also covered cancelled/rejected rows,
    // preventing an exact timeslot from ever being booked again. Active overlap
    // safety is enforced transactionally while inactive slots remain reusable.
    await client.query(`ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_tenant_id_start_time_end_time_key`);
    await client.query(`ALTER TABLE bookings DROP CONSTRAINT IF EXISTS bookings_tenant_id_booking_date_booking_time_key`);
    // Replace the old partial index once; the versioned index is idempotent on boot.
    await client.query(`DROP INDEX IF EXISTS idx_bookings_active_states`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_active_states_v2 ON bookings (tenant_id, start_time, end_time) WHERE status IN ('confirmed', 'pending_payment', 'pending_manual_confirmation', 'pending_after_hours_confirmation')`);

    // ── Marketing partner agreements ────────────────────────────────────────
    // The public token is stored only as a SHA-256 hash. It is consumed when
    // the partner signs, so forwarding an old invitation cannot reopen it.
    await client.query(`
        CREATE TABLE IF NOT EXISTS partner_agreements (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            partner_email TEXT NOT NULL,
            partner_name TEXT,
            partner_address TEXT,
            approved_social_platforms TEXT,
            status TEXT NOT NULL DEFAULT 'invited',
            signing_token_hash TEXT UNIQUE,
            signing_token_expires_at TIMESTAMPTZ,
            partner_signature TEXT,
            partner_title TEXT,
            partner_witness_name TEXT,
            partner_witness_signature TEXT,
            partner_signed_at TIMESTAMPTZ,
            partner_signing_ip TEXT,
            partner_signing_user_agent TEXT,
            effective_date DATE,
            owner_signature TEXT,
            owner_printed_name TEXT,
            owner_title TEXT,
            owner_witness_name TEXT,
            owner_witness_signature TEXT,
            owner_signed_at TIMESTAMPTZ,
            owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            partner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_partner_agreements_email ON partner_agreements (LOWER(partner_email))`);
    await client.query(`ALTER TABLE partner_agreements ADD COLUMN IF NOT EXISTS access_role TEXT NOT NULL DEFAULT 'platform_partner'`);
    await client.query(`ALTER TABLE partner_agreements ADD COLUMN IF NOT EXISTS pending_password_hash TEXT`);
    
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS buffer_time_minutes INT DEFAULT 0`);
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS payment_mode TEXT DEFAULT 'tenant_default'`);
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS payment_requirement_type TEXT DEFAULT 'none'`);
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS deposit_type TEXT DEFAULT 'percentage'`);
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC DEFAULT 0`);
    await client.query(`ALTER TABLE services ADD COLUMN IF NOT EXISTS image_url TEXT`);
    await client.query(`UPDATE services SET payment_mode='paypal' WHERE payment_mode='wipay'`);
    await client.query(`UPDATE tenants SET default_payment_mode='paypal', wipay_enabled=false WHERE default_payment_mode='wipay'`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS business_hours JSONB DEFAULT NULL`);

    // ── Booking Payments ──────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS booking_payments (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            booking_id UUID REFERENCES bookings(id) ON DELETE CASCADE,
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            provider TEXT NOT NULL,
            payment_type TEXT DEFAULT 'full',
            amount_due NUMERIC NOT NULL,
            amount_paid NUMERIC DEFAULT 0,
            status TEXT DEFAULT 'pending',
            external_reference TEXT,
            gateway_response JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`ALTER TABLE booking_payments ADD COLUMN IF NOT EXISTS currency TEXT DEFAULT 'JMD'`);

    // ── Ledger Schema (Phase 2) ────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS ledger_accounts (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            code TEXT NOT NULL,
            name TEXT NOT NULL,
            type TEXT NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
            description TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(tenant_id, code)
        )
    `);

    await client.query(`
        CREATE TABLE IF NOT EXISTS ledger_transactions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            description TEXT NOT NULL,
            reference_type TEXT,
            reference_id TEXT,
            transaction_date TIMESTAMPTZ DEFAULT NOW(),
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    await client.query(`
        CREATE TABLE IF NOT EXISTS journal_entries (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            transaction_id UUID REFERENCES ledger_transactions(id) ON DELETE CASCADE,
            account_id UUID REFERENCES ledger_accounts(id) ON DELETE RESTRICT,
            type TEXT NOT NULL CHECK (type IN ('debit', 'credit')),
            amount NUMERIC NOT NULL CHECK (amount > 0),
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // Strictly enforce debits = credits at the transaction level using a deferred trigger constraint.
    // Wait, deferred triggers require custom function creation which can be complex.
    // We will enforce this balance strictly at the application boundary within our transaction block.
    // (A DB-level trigger would be ideal, but for now we enforce via the Ledger Service API).

    // Indexes for fast tenant-scoped lookups
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_tenant_date ON bookings(tenant_id, booking_date)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_tenant_email ON bookings(tenant_id, email)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_sync_status ON bookings(tenant_id, sync_status)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_bookings_calendar_event ON bookings(calendar_event_id)`);

    // ── Calendar Connections ──────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS calendar_connections (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            user_id UUID REFERENCES users(id) ON DELETE CASCADE,
            provider TEXT NOT NULL,
            provider_account_id TEXT NOT NULL,
            encrypted_access_token TEXT NOT NULL,
            encrypted_refresh_token TEXT,
            token_expires_at TIMESTAMPTZ,
            sync_channel_id TEXT,
            sync_resource_id TEXT,
            sync_expires_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(tenant_id, provider)
        )
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_calendar_conn_tenant ON calendar_connections(tenant_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_calendar_conn_webhook ON calendar_connections(sync_channel_id)`);
    await client.query(`CREATE TABLE IF NOT EXISTS calendar_oauth_states (
        state_hash TEXT PRIMARY KEY,tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,provider TEXT NOT NULL,return_to TEXT,
        expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW()+INTERVAL '10 minutes',created_at TIMESTAMPTZ DEFAULT NOW()
    )`);

    // ── Orders ────────────────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS orders (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            session_id TEXT UNIQUE,
            customer_name TEXT,
            customer_email TEXT,
            customer_phone TEXT,
            shipping_address TEXT,
            city TEXT,
            country TEXT,
            status TEXT DEFAULT 'draft',
            total_amount NUMERIC,
            currency TEXT DEFAULT 'USD',
            payment_ref TEXT,
            notes TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    await client.query(`
        CREATE TABLE IF NOT EXISTS order_items (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            order_id UUID REFERENCES orders(id) ON DELETE CASCADE,
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            suit_name TEXT,
            gender TEXT,
            measurements JSONB,
            price NUMERIC
        )
    `);

    // ── Payments ──────────────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS payments (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            order_id UUID REFERENCES orders(id) ON DELETE SET NULL,
            booking_id UUID REFERENCES bookings(id) ON DELETE SET NULL,
            provider TEXT DEFAULT 'wipay',
            transaction_id TEXT,
            amount NUMERIC,
            currency TEXT,
            status TEXT DEFAULT 'pending',
            metadata JSONB DEFAULT '{}',
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Unavailable Slots (Admin Controlled) ──────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS unavailable_slots (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            block_type TEXT NOT NULL,
            block_date DATE NOT NULL,
            block_time TIME,
            reason TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Design Inquiries ──────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS design_inquiries (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            customer_name TEXT NOT NULL,
            customer_email TEXT NOT NULL,
            customer_phone TEXT,
            design_name TEXT,
            gender TEXT,
            fabric TEXT,
            target_date DATE,
            description TEXT,
            booking_date DATE,
            booking_time TIME,
            has_photo BOOLEAN DEFAULT false,
            status TEXT DEFAULT 'new',
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Audit Log ─────────────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS audit_log (
            id BIGSERIAL PRIMARY KEY,
            tenant_id UUID,
            user_id UUID,
            actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            action TEXT NOT NULL,
            entity TEXT,
            entity_id TEXT,
            old_status TEXT,
            new_status TEXT,
            note TEXT,
            metadata JSONB DEFAULT '{}',
            ip_address TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL`);
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS old_status TEXT`);
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS new_status TEXT`);
    await client.query(`ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS note TEXT`);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_audit_tenant ON audit_log(tenant_id, created_at DESC)`);

    // ── Tenant developer jobs / issue tickets ────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS support_jobs (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            submitted_by UUID REFERENCES users(id) ON DELETE SET NULL,
            category TEXT NOT NULL DEFAULT 'general',
            subject TEXT NOT NULL,
            description TEXT NOT NULL,
            page_url TEXT,
            status TEXT NOT NULL DEFAULT 'submitted',
            developer_note TEXT,
            assigned_to UUID REFERENCES users(id) ON DELETE SET NULL,
            reviewed_at TIMESTAMPTZ,
            completed_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_support_jobs_status ON support_jobs(status, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_support_jobs_tenant ON support_jobs(tenant_id, created_at DESC)`);

    // ── Deposit Sessions ──────────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS deposit_sessions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            deposit_id TEXT UNIQUE NOT NULL,
            customer_name TEXT,
            customer_email TEXT,
            customer_phone TEXT,
            design_data JSONB,
            amount NUMERIC DEFAULT 0,
            currency TEXT DEFAULT 'JMD',
            status TEXT DEFAULT 'pending',
            payment_ref TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Custom Theme Requests ─────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS custom_theme_requests (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
            status TEXT DEFAULT 'pending',
            deposit_required BOOLEAN DEFAULT true,
            deposit_paid BOOLEAN DEFAULT false,
            quoted_price NUMERIC,
            final_price NUMERIC,
            approved_scope TEXT,
            notes TEXT,
            assigned_developer TEXT,
            delivery_status TEXT DEFAULT 'not_started',
            payment_state TEXT DEFAULT 'unpaid',
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);

    // ── Seed Plans ────────────────────────────────────────────────────────────
    await client.query(`
        INSERT INTO plans (id, name, price_monthly, features, limits) VALUES
        ('starter', 'Starter', 0, '{"emailNotifications":true,"adminDashboard":true,"designInquiries":false,"dhlShipping":false,"customBranding":false}', '{"bookings_per_month":50,"users":1}'),
        ('pro', 'Pro', 4900, '{"emailNotifications":true,"adminDashboard":true,"designInquiries":true,"dhlShipping":true,"customBranding":true}', '{"bookings_per_month":500,"users":5}'),
        ('enterprise', 'Enterprise', 19900, '{"emailNotifications":true,"adminDashboard":true,"designInquiries":true,"dhlShipping":true,"customBranding":true,"dedicatedSupport":true,"apiAccess":true}', '{"bookings_per_month":-1,"users":-1}')
        ON CONFLICT (id) DO NOTHING
    `);

    // ── Seed Themes ───────────────────────────────────────────────────────────
    await client.query(`
        INSERT INTO themes (name, category, template_path, business_config) VALUES
        ('Blush & Braids', 'Hair & Beauty', '/Template/Hairdresser.html', '{"services": [{"name": "Blowout & Style", "duration_minutes": 45, "price": 55}, {"name": "Balayage / Highlights", "duration_minutes": 150, "price": 180}]}'::jsonb),
        ('Serenity Health', 'Medical', '/Template/Health.html', '{"services": [{"name": "Annual Wellness Exam", "duration_minutes": 45, "price": 40}, {"name": "Telehealth Visit", "duration_minutes": 20, "price": 30}]}'::jsonb),
        ('Lumina Lens', 'Photography', '/Template/photography.html', '{"services": [{"name": "Portrait Session", "duration_minutes": 60, "price": 350}, {"name": "Couple / Engagement", "duration_minutes": 90, "price": 550}]}'::jsonb),
        ('Gather & Grace', 'Events', '/Template/Events.html', '{"services": [{"name": "Wedding Package", "duration_minutes": 0, "price": 3500}, {"name": "Corporate Event", "duration_minutes": 0, "price": 2200}]}'::jsonb),
        ('Botanica Spa', 'Spa/Wellness', '/Template/Spa.html', '{"services": [{"name": "Signature Botanical Facial", "duration_minutes": 75, "price": 135}, {"name": "Aromatherapy Massage", "duration_minutes": 90, "price": 165}]}'::jsonb),
        ('Pulse Studio', 'Fitness', '/Template/Fitness.html', '{"services": [{"name": "HIIT FUSION", "duration_minutes": 45, "price": 0}, {"name": "POWER VINYASA", "duration_minutes": 60, "price": 0}]}'::jsonb),
        ('Meridian Law', 'Legal', '/Template/Law.html', '{"services": [{"name": "Initial Consultation", "duration_minutes": 30, "price": 150}, {"name": "Extended Consultation", "duration_minutes": 60, "price": 275}]}'::jsonb),
        ('Iron & Blade', 'Barber', '/Template/barber.html', '{"services": [{"name": "Signature Haircut", "duration_minutes": 45, "price": 40}, {"name": "Fade & Blend", "duration_minutes": 50, "price": 45}, {"name": "Beard Trim & Shape", "duration_minutes": 30, "price": 25}, {"name": "The Full Treatment", "duration_minutes": 75, "price": 60}, {"name": "Hot Towel Shave", "duration_minutes": 40, "price": 35}]}'::jsonb),
        ('Elegant Nails', 'Nail Tech', '/Template/nail_tech.html', '{"services": [{"name": "Acrylic Full Set", "duration_minutes": 90, "price": 80}]}'::jsonb),
        ('Pro Auto Care', 'Mechanic', '/Template/mechanic.html', '{"services": [{"name": "Oil Change & Inspection", "duration_minutes": 45, "price": 120}, {"name": "Brake Pad Replacement", "duration_minutes": 120, "price": 250}, {"name": "Full Diagnostics", "duration_minutes": 90, "price": 150}]}'::jsonb),
        ('GreenScape Landscaping', 'Landscaping', '/demo/landscaping', '{"services": [{"name": "Garden Consultation", "duration_minutes": 45, "price": 2500}, {"name": "Lawn Care Visit", "duration_minutes": 90, "price": 6000}]}'::jsonb),
        ('FreshStart Cleaning', 'Cleaning Services', '/demo/cleaning', '{"services": [{"name": "Standard Home Clean", "duration_minutes": 120, "price": 8000}, {"name": "Deep Cleaning", "duration_minutes": 240, "price": 16000}]}'::jsonb),
        ('Island Occasion Rentals', 'Party & Equipment Rentals', '/demo/party-rentals', '{"services": [{"name": "Chairs & Tables Enquiry", "duration_minutes": 30, "price": 0}, {"name": "Tent & Canopy Consultation", "duration_minutes": 45, "price": 0}, {"name": "Party Package Consultation", "duration_minutes": 45, "price": 0}, {"name": "General Equipment Hire Enquiry", "duration_minutes": 30, "price": 0}]}'::jsonb),
        ('Island Drive Rentals', 'Car Rentals', '/demo/car-rental', '{"services": [{"name": "Compact Car Enquiry", "duration_minutes": 30, "price": 0}, {"name": "SUV Rental Enquiry", "duration_minutes": 30, "price": 0}, {"name": "Van & Group Hire Enquiry", "duration_minutes": 45, "price": 0}, {"name": "Long-term Rental Consultation", "duration_minutes": 45, "price": 0}]}'::jsonb),
        ('Yaad Table Catering', 'Catering', '/demo/catering', '{"services": [{"name": "Event Catering Consultation", "duration_minutes": 45, "price": 0}, {"name": "Corporate Lunch Enquiry", "duration_minutes": 30, "price": 0}, {"name": "Wedding Menu Consultation", "duration_minutes": 60, "price": 0}, {"name": "Small Gathering Enquiry", "duration_minutes": 30, "price": 0}]}'::jsonb),
        ('Fresh Ride Detailing', 'Car Wash & Detailing', '/demo/detailing', '{"services": [{"name": "Exterior Wash", "duration_minutes": 45, "price": 2000}, {"name": "Interior Clean", "duration_minutes": 60, "price": 3500}, {"name": "Full Wash & Detail", "duration_minutes": 120, "price": 6000}, {"name": "Paint Care Consultation", "duration_minutes": 30, "price": 0}]}'::jsonb),
        ('YaadFix Home Services', 'Home Repairs & Maintenance', '/demo/home-repairs', '{"services": [{"name": "Home Maintenance Assessment", "duration_minutes": 45, "price": 2500}, {"name": "Small Repair Visit", "duration_minutes": 60, "price": 4500}, {"name": "Plumbing Assessment", "duration_minutes": 45, "price": 2500}, {"name": "Painting & Refresh Consultation", "duration_minutes": 45, "price": 0}]}'::jsonb),
        ('BrightPath Tutoring', 'Tutoring & Lessons', '/demo/tutoring', '{"services": [{"name": "Mathematics Lesson", "duration_minutes": 60, "price": 2500}, {"name": "English Language Lesson", "duration_minutes": 60, "price": 2500}, {"name": "PEP Preparation Session", "duration_minutes": 60, "price": 3000}, {"name": "CSEC Study Consultation", "duration_minutes": 30, "price": 0}]}'::jsonb),
        ('Island Sound Music', 'Musicians & Live Entertainment', '/demo/musicians', '{"services": [{"name": "Live Performance Enquiry", "duration_minutes": 30, "price": 0}, {"name": "Wedding & Private Event Enquiry", "duration_minutes": 45, "price": 0}, {"name": "Church & Worship Event Enquiry", "duration_minutes": 30, "price": 0}, {"name": "Studio Session Enquiry", "duration_minutes": 30, "price": 0}]}'::jsonb),
        ('Universal Services', 'General / Universal', '/Template/universal_booking.html', '{"services": [{"name": "Consultation", "duration_minutes": 30, "price": 50}, {"name": "Professional Service", "duration_minutes": 60, "price": 120}]}'::jsonb)
        ON CONFLICT (name) DO NOTHING
    `);
    await seedCareerStarters(client);
    await require('./bookingIntake').migrateBookingIntake(client);
    await migrateNewsletter(client);
    await migrateServiceFollowups(client);
    await migratePatientWorkspace(client);
    await migratePlatformAnnouncements(client);
    // Theme previews now open the live website demo for that template.
    for (const [themeName, themeKey] of Object.entries(THEME_KEYS)) {
        await client.query(`UPDATE themes SET template_path = $1 WHERE name = $2 AND template_path IS DISTINCT FROM $1`, [`/demo/${themeKey}`, themeName]);
    }

    // ── Tenant Website (Website Builder) ──────────────────────────────────────
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS site_config JSONB DEFAULT NULL`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS site_draft JSONB DEFAULT NULL`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS site_published_at TIMESTAMPTZ`);
    await migrateSiteTemplates(client);
    await client.query(`
        CREATE TABLE IF NOT EXISTS tenant_media (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            kind TEXT NOT NULL,
            mime TEXT NOT NULL,
            filename TEXT,
            size_bytes INTEGER NOT NULL,
            width INTEGER,
            height INTEGER,
            duration_seconds NUMERIC,
            data BYTEA NOT NULL,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    // EXTERNAL = uncompressed TOAST, so byte-range reads for video don't decompress the whole file.
    await client.query(`ALTER TABLE tenant_media ALTER COLUMN data SET STORAGE EXTERNAL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tenant_media_tenant ON tenant_media(tenant_id, created_at DESC)`);

    // ── Impersonation Sessions (Platform Console) ──────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS impersonation_sessions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            actor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            target_tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            target_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
            mode TEXT NOT NULL DEFAULT 'read_only',
            reason TEXT,
            ip_address TEXT,
            user_agent TEXT,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            expires_at TIMESTAMPTZ DEFAULT NOW() + INTERVAL '30 minutes',
            revoked_at TIMESTAMPTZ
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_imp_actor ON impersonation_sessions(actor_user_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_imp_tenant ON impersonation_sessions(target_tenant_id)`);

    // ── Password Reset Tokens ────────────────────────────────────────────────
    await client.query(`
        CREATE TABLE IF NOT EXISTS password_reset_tokens (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            token_hash TEXT NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            used BOOLEAN DEFAULT false,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_prt_user ON password_reset_tokens(user_id)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_prt_token_hash ON password_reset_tokens(token_hash)`);

    // Tenant booking invoices retain the original service and business identity.
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS invoice_settings JSONB NOT NULL DEFAULT '{}'`);
    await client.query(`CREATE TABLE IF NOT EXISTS booking_invoices (
        id BIGSERIAL PRIMARY KEY,tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        booking_id UUID NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        snapshot JSONB NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_booking_invoices_tenant ON booking_invoices(tenant_id,id DESC)`);
    await client.query(`CREATE TABLE IF NOT EXISTS booking_reviews (
        id BIGSERIAL PRIMARY KEY,tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        booking_id UUID NOT NULL UNIQUE REFERENCES bookings(id) ON DELETE CASCADE,
        display_name TEXT NOT NULL,rating SMALLINT NOT NULL CHECK(rating BETWEEN 1 AND 5),
        comment TEXT NOT NULL CHECK(char_length(comment) BETWEEN 1 AND 1200),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_booking_reviews_tenant ON booking_reviews(tenant_id,id DESC)`);

    // ── Subscription Invoices ────────────────────────────────────────────────
    // Tracks every subscription invoice dispatched by the platform.
    // UNIQUE(provider, provider_event_id) acts as a hard DB-level idempotency guard.
    // UNIQUE(invoice_number) protects the human-facing invoice number.
    await client.query(`
        CREATE TABLE IF NOT EXISTS subscription_invoices (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
            provider TEXT NOT NULL DEFAULT 'paypal',
            provider_event_id TEXT NOT NULL,
            subscription_id TEXT,
            invoice_number TEXT NOT NULL,
            amount NUMERIC(12,2) NOT NULL,
            currency TEXT DEFAULT 'USD',
            plan_name TEXT DEFAULT 'Monthly',
            billing_period TEXT,
            status TEXT DEFAULT 'processing',
            sent_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE(provider, provider_event_id),
            UNIQUE(invoice_number)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sub_inv_tenant ON subscription_invoices(tenant_id)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_sub_inv_event ON subscription_invoices(provider_event_id)`);

    // ── Rescheduling & self-service manage links ──────────────────────────────
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS reschedule_policy JSONB DEFAULT '{}'::jsonb`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS reschedule_count INTEGER NOT NULL DEFAULT 0`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS last_rescheduled_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancelled_by TEXT`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS cancellation_reason TEXT`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS booking_reschedules (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            requested_by TEXT NOT NULL CHECK (requested_by IN ('client', 'staff')),
            actor_user_id UUID,
            status TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'pending', 'declined', 'superseded')),
            old_date DATE, old_time TIME, old_start TIMESTAMPTZ,
            new_date DATE NOT NULL, new_time TIME NOT NULL, new_start TIMESTAMPTZ, new_end TIMESTAMPTZ,
            reason_code TEXT,
            reason TEXT,
            staff_note TEXT,
            client_notified BOOLEAN NOT NULL DEFAULT false,
            decided_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_booking_reschedules_booking ON booking_reschedules(booking_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_booking_reschedules_pending ON booking_reschedules(tenant_id) WHERE status = 'pending'`);

    // ── Notifications (in-app inbox + Web Push) ───────────────────────────────
    await client.query(`CREATE TABLE IF NOT EXISTS app_secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW())`);
    await client.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_prefs JSONB DEFAULT '{}'::jsonb`);
    await client.query(`ALTER TABLE bookings ADD COLUMN IF NOT EXISTS staff_reminder_sent_at TIMESTAMPTZ`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS daily_summary_sent_on DATE`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS notifications (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            type TEXT NOT NULL,
            title TEXT NOT NULL,
            body TEXT,
            url TEXT,
            booking_id UUID,
            tag TEXT,
            read_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id) WHERE read_at IS NULL`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            endpoint TEXT NOT NULL UNIQUE,
            p256dh TEXT NOT NULL,
            auth TEXT NOT NULL,
            device_label TEXT,
            user_agent TEXT,
            failure_count INTEGER NOT NULL DEFAULT 0,
            last_used_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)`);

    // ── Online shop: products, orders, delivery ───────────────────────────────
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS shop_settings JSONB DEFAULT '{}'::jsonb`);
    await client.query(`ALTER TABLE tenants ADD COLUMN IF NOT EXISTS shop_order_seq INTEGER NOT NULL DEFAULT 1000`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS products (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            name TEXT NOT NULL,
            description TEXT,
            category TEXT,
            price NUMERIC(12,2) NOT NULL DEFAULT 0,
            compare_at_price NUMERIC(12,2),
            currency TEXT NOT NULL DEFAULT 'JMD',
            images JSONB NOT NULL DEFAULT '[]'::jsonb,
            sku TEXT,
            track_inventory BOOLEAN NOT NULL DEFAULT true,
            stock_quantity INTEGER,
            low_stock_threshold INTEGER NOT NULL DEFAULT 3,
            variant_label TEXT,
            variants JSONB NOT NULL DEFAULT '[]'::jsonb,
            max_per_order INTEGER NOT NULL DEFAULT 0,
            active BOOLEAN NOT NULL DEFAULT true,
            featured BOOLEAN NOT NULL DEFAULT false,
            pickup_only BOOLEAN NOT NULL DEFAULT false,
            archived BOOLEAN NOT NULL DEFAULT false,
            sort_order INTEGER NOT NULL DEFAULT 0,
            low_stock_alerted_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_products_tenant ON products(tenant_id, archived, active)`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS shop_orders (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            order_number INTEGER NOT NULL,
            status TEXT NOT NULL DEFAULT 'confirmed',
            payment_mode TEXT NOT NULL DEFAULT 'none',
            payment_status TEXT NOT NULL DEFAULT 'unpaid',
            payment_reference TEXT,
            receipt_image TEXT,
            customer_name TEXT NOT NULL,
            customer_email TEXT,
            customer_phone TEXT NOT NULL,
            delivery_key TEXT NOT NULL,
            delivery_label TEXT NOT NULL,
            delivery_kind TEXT NOT NULL,
            delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
            delivery_address JSONB NOT NULL DEFAULT '{}'::jsonb,
            subtotal NUMERIC(12,2) NOT NULL DEFAULT 0,
            total NUMERIC(12,2) NOT NULL DEFAULT 0,
            currency TEXT NOT NULL DEFAULT 'JMD',
            customer_note TEXT,
            staff_note TEXT,
            tracking_number TEXT,
            tracking_url TEXT,
            cancel_reason TEXT,
            cancelled_by TEXT,
            stock_released BOOLEAN NOT NULL DEFAULT false,
            terms_accepted_at TIMESTAMPTZ,
            source TEXT NOT NULL DEFAULT 'online',
            paid_at TIMESTAMPTZ,
            fulfilled_at TIMESTAMPTZ,
            completed_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ DEFAULT NOW(),
            updated_at TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE (tenant_id, order_number)
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_shop_orders_tenant_created ON shop_orders(tenant_id, created_at DESC)`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_shop_orders_tenant_status ON shop_orders(tenant_id, status)`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS shop_order_items (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            order_id UUID NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            product_id UUID REFERENCES products(id) ON DELETE SET NULL,
            variant_id TEXT,
            name TEXT NOT NULL,
            variant_label TEXT,
            sku TEXT,
            unit_price NUMERIC(12,2) NOT NULL,
            quantity INTEGER NOT NULL,
            line_total NUMERIC(12,2) NOT NULL,
            image_url TEXT
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_shop_order_items_order ON shop_order_items(order_id)`);
    await client.query(`
        CREATE TABLE IF NOT EXISTS shop_order_events (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            order_id UUID NOT NULL REFERENCES shop_orders(id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            actor TEXT NOT NULL DEFAULT 'system',
            actor_user_id UUID,
            from_status TEXT,
            to_status TEXT,
            note TEXT,
            customer_notified BOOLEAN NOT NULL DEFAULT false,
            created_at TIMESTAMPTZ DEFAULT NOW()
        )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_shop_order_events_order ON shop_order_events(order_id, created_at)`);
    await client.query(`CREATE TABLE IF NOT EXISTS whatsapp_settings (id INTEGER PRIMARY KEY CHECK(id=1), config JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`);
    await client.query(`CREATE TABLE IF NOT EXISTS whatsapp_preferences (tenant_id UUID PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE, enabled BOOLEAN DEFAULT true, providers JSONB DEFAULT '[]', reminders JSONB DEFAULT '[24,2]', updated_at TIMESTAMPTZ DEFAULT NOW())`);
    await client.query(`CREATE TABLE IF NOT EXISTS whatsapp_events (id BIGSERIAL PRIMARY KEY, booking_id UUID NOT NULL REFERENCES bookings(id) ON DELETE CASCADE, kind TEXT NOT NULL, previous JSONB, version TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT NOW(), processed_at TIMESTAMPTZ, UNIQUE(booking_id,kind,version))`);
    await client.query(`CREATE TABLE IF NOT EXISTS whatsapp_deliveries (id BIGSERIAL PRIMARY KEY, event_id BIGINT REFERENCES whatsapp_events(id), tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE, booking_id UUID REFERENCES bookings(id) ON DELETE CASCADE, recipient TEXT NOT NULL, template TEXT NOT NULL, variables JSONB NOT NULL, status TEXT NOT NULL DEFAULT 'pending', message_sid TEXT UNIQUE, error TEXT, created_at TIMESTAMPTZ DEFAULT NOW(), updated_at TIMESTAMPTZ DEFAULT NOW(), UNIQUE(event_id,recipient,template))`);
    await client.query(`ALTER TABLE whatsapp_events ADD COLUMN IF NOT EXISTS snapshot JSONB`);
    await client.query(`ALTER TABLE whatsapp_preferences ADD COLUMN IF NOT EXISTS enabled_at TIMESTAMPTZ DEFAULT NOW()`);
    await client.query(`CREATE TABLE IF NOT EXISTS whatsapp_optouts (phone TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT NOW())`);
    await client.query(`ALTER TABLE whatsapp_deliveries ADD COLUMN IF NOT EXISTS attempts INTEGER DEFAULT 0`);
    await client.query(`ALTER TABLE whatsapp_deliveries ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ DEFAULT NOW()`);
    await client.query(`ALTER TABLE whatsapp_preferences ADD COLUMN IF NOT EXISTS daily_limit INTEGER DEFAULT 100`);
    // Enable existing businesses once; later explicit tenant opt-outs must survive restarts.
    await client.query(`ALTER TABLE whatsapp_preferences ALTER COLUMN enabled SET DEFAULT true`);
    await client.query(`CREATE TABLE IF NOT EXISTS whatsapp_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ DEFAULT NOW())`);
    await client.query(`DO $$ BEGIN
      INSERT INTO whatsapp_migrations(version) VALUES('tenant_defaults_v1') ON CONFLICT DO NOTHING;
      IF FOUND THEN
        UPDATE whatsapp_preferences SET enabled_at=CASE WHEN enabled THEN enabled_at ELSE NOW() END, enabled=true,updated_at=NOW();
      END IF;
    END $$`);
    await client.query(`DO $$ BEGIN
      INSERT INTO whatsapp_migrations(version) VALUES('platform_pause_2026_11_11') ON CONFLICT DO NOTHING;
      IF FOUND THEN
        UPDATE whatsapp_settings SET config=jsonb_set(config,'{enabled}','false'),updated_at=NOW() WHERE id=1;
      END IF;
    END $$`);
    await client.query(`INSERT INTO whatsapp_preferences(tenant_id) SELECT id FROM tenants ON CONFLICT(tenant_id) DO NOTHING`);
    await client.query(`CREATE OR REPLACE FUNCTION create_tenant_whatsapp_defaults() RETURNS trigger AS $$
      BEGIN INSERT INTO whatsapp_preferences(tenant_id) VALUES(NEW.id) ON CONFLICT DO NOTHING; RETURN NEW; END;
    $$ LANGUAGE plpgsql`);
    await client.query(`DROP TRIGGER IF EXISTS tenant_whatsapp_defaults ON tenants`);
    await client.query(`CREATE TRIGGER tenant_whatsapp_defaults AFTER INSERT ON tenants FOR EACH ROW EXECUTE FUNCTION create_tenant_whatsapp_defaults()`);
    await client.query(`CREATE INDEX IF NOT EXISTS whatsapp_events_pending ON whatsapp_events(id) WHERE processed_at IS NULL`);
    await client.query(`CREATE OR REPLACE FUNCTION capture_whatsapp_booking() RETURNS trigger AS $$
    DECLARE k TEXT; BEGIN
      IF NOT EXISTS (SELECT 1 FROM whatsapp_settings WHERE id=1 AND config->>'enabled'='true') THEN RETURN NEW; END IF;
      IF NOT EXISTS (SELECT 1 FROM whatsapp_preferences WHERE tenant_id=NEW.tenant_id AND enabled) THEN RETURN NEW; END IF;
      IF TG_OP='INSERT' THEN k := 'new';
      ELSIF NEW.status IN ('cancelled','rejected') AND OLD.status IS DISTINCT FROM NEW.status THEN k := 'cancelled';
      ELSIF (NEW.booking_date,NEW.booking_time) IS DISTINCT FROM (OLD.booking_date,OLD.booking_time) THEN k := 'rescheduled';
      ELSIF NEW.status='confirmed' AND OLD.status IS DISTINCT FROM NEW.status THEN k := 'confirmed';
      ELSE RETURN NEW; END IF;
      INSERT INTO whatsapp_events(booking_id,kind,previous,version,snapshot) VALUES(NEW.id,k,CASE WHEN TG_OP='UPDATE' THEN to_jsonb(OLD) ELSE NULL END, clock_timestamp()::text,to_jsonb(NEW));
      RETURN NEW;
    END; $$ LANGUAGE plpgsql`);
    await client.query(`DROP TRIGGER IF EXISTS whatsapp_booking_event ON bookings`);
    await client.query(`CREATE TRIGGER whatsapp_booking_event AFTER INSERT OR UPDATE ON bookings FOR EACH ROW EXECUTE FUNCTION capture_whatsapp_booking()`);

}

module.exports = { query, transaction, initDatabase, getPool };
