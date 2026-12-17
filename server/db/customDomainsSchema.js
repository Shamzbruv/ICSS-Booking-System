/**
 * Custom Domain add-on schema. Additive and idempotent: safe to run on every boot.
 *
 * - tenant_addons: one row per add-on purchase attempt. Payment lifecycle lives here.
 * - tenant_addon_events: append-only payment/audit history for each add-on.
 * - tenant_domains: one row per hostname claim. Domain lifecycle lives here.
 * - tenant_domain_events: append-only history of checks, provider changes and owner actions.
 *
 * Rollback: the feature is off unless CUSTOM_DOMAINS_ENABLED=true. The tables can be left
 * in place when switching it off; nothing else in the platform reads them.
 */
async function migrateCustomDomains(client) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS tenant_addons (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            addon_key TEXT NOT NULL CHECK (addon_key IN ('custom_domain')),
            provider TEXT NOT NULL DEFAULT 'paypal',
            plan_id TEXT,
            currency TEXT,
            amount NUMERIC(10,2),
            external_subscription_id TEXT,
            checkout_reference TEXT NOT NULL,
            checkout_expires_at TIMESTAMPTZ,
            approve_url TEXT,
            requested_hostname TEXT,
            provider_status TEXT,
            status TEXT NOT NULL DEFAULT 'pending_approval'
                CHECK (status IN ('pending_approval','pending_payment','active','past_due','cancelled','expired','abandoned','refunded','complimentary')),
            paid_through TIMESTAMPTZ,
            grace_until TIMESTAMPTZ,
            next_billing_at TIMESTAMPTZ,
            last_payment_at TIMESTAMPTZ,
            last_payment_amount NUMERIC(10,2),
            last_payment_currency TEXT,
            last_transaction_id TEXT,
            cancelled_at TIMESTAMPTZ,
            cancel_reason TEXT,
            comp_until TIMESTAMPTZ,
            comp_reason TEXT,
            comp_granted_by UUID,
            base_inactive_since TIMESTAMPTZ,
            needs_review BOOLEAN NOT NULL DEFAULT false,
            review_reason TEXT,
            last_reconciled_at TIMESTAMPTZ,
            reconcile_error TEXT,
            created_by UUID,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_addons_reference ON tenant_addons(checkout_reference)`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_addons_subscription ON tenant_addons(provider, external_subscription_id) WHERE external_subscription_id IS NOT NULL`);
    // At most one open (pending or entitled) add-on of each kind per business: no double recurring charges.
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_addons_one_open ON tenant_addons(tenant_id, addon_key)
        WHERE status IN ('pending_approval','pending_payment','active','past_due','complimentary')`);
    await client.query(`CREATE INDEX IF NOT EXISTS tenant_addons_reconcile ON tenant_addons(last_reconciled_at NULLS FIRST) WHERE status <> 'abandoned'`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS tenant_addon_events (
            id BIGSERIAL PRIMARY KEY,
            addon_id UUID NOT NULL REFERENCES tenant_addons(id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            event_type TEXT NOT NULL,
            provider_event_id TEXT,
            transaction_id TEXT,
            amount NUMERIC(10,2),
            currency TEXT,
            from_status TEXT,
            to_status TEXT,
            detail JSONB NOT NULL DEFAULT '{}'::jsonb,
            actor_user_id UUID,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_addon_events_provider_event ON tenant_addon_events(provider_event_id) WHERE provider_event_id IS NOT NULL`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_addon_events_payment ON tenant_addon_events(addon_id, transaction_id, event_type) WHERE transaction_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS tenant_addon_events_addon ON tenant_addon_events(addon_id, created_at DESC)`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS tenant_domains (
            id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            addon_id UUID REFERENCES tenant_addons(id) ON DELETE SET NULL,
            hostname TEXT NOT NULL,
            display_hostname TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending_dns'
                CHECK (status IN ('pending_dns','verifying','active','error','disabled','released')),
            provider TEXT NOT NULL,
            provider_hostname_id TEXT,
            ownership_status TEXT,
            ssl_status TEXT,
            dns_status TEXT,
            dns_target TEXT,
            verification_records JSONB NOT NULL DEFAULT '[]'::jsonb,
            is_primary BOOLEAN NOT NULL DEFAULT true,
            last_error TEXT,
            last_checked_at TIMESTAMPTZ,
            next_check_at TIMESTAMPTZ DEFAULT NOW(),
            check_attempts INTEGER NOT NULL DEFAULT 0,
            verified_at TIMESTAMPTZ,
            activated_at TIMESTAMPTZ,
            activation_notified_at TIMESTAMPTZ,
            disabled_at TIMESTAMPTZ,
            disabled_reason TEXT,
            suspended_by_platform BOOLEAN NOT NULL DEFAULT false,
            released_at TIMESTAMPTZ,
            quarantine_until TIMESTAMPTZ,
            created_by UUID,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    // A hostname can be claimed by only one live record, and (phase 1) each business has one slot.
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_domains_hostname_claim ON tenant_domains(hostname) WHERE status <> 'released'`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS tenant_domains_one_slot ON tenant_domains(tenant_id) WHERE status <> 'released'`);
    await client.query(`CREATE INDEX IF NOT EXISTS tenant_domains_due ON tenant_domains(next_check_at) WHERE status <> 'released'`);
    await client.query(`CREATE INDEX IF NOT EXISTS tenant_domains_released ON tenant_domains(hostname, quarantine_until) WHERE status = 'released'`);

    await client.query(`
        CREATE TABLE IF NOT EXISTS tenant_domain_events (
            id BIGSERIAL PRIMARY KEY,
            domain_id UUID NOT NULL REFERENCES tenant_domains(id) ON DELETE CASCADE,
            tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
            source TEXT NOT NULL,
            event_type TEXT NOT NULL,
            from_status TEXT,
            to_status TEXT,
            detail JSONB NOT NULL DEFAULT '{}'::jsonb,
            actor_user_id UUID,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`);
    await client.query(`CREATE INDEX IF NOT EXISTS tenant_domain_events_domain ON tenant_domain_events(domain_id, created_at DESC)`);
}

module.exports = { migrateCustomDomains };
