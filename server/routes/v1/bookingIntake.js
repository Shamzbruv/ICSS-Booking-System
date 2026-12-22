const express = require('express');
const { query, transaction } = require('../../db/connection');
const { authenticate, requireTenantOwnership } = require('../../middleware/auth');
const { themeKeyForName } = require('../../services/siteConfig');
const { UUID, normalizeDefinition } = require('../../services/bookingIntake');
const router = express.Router();
const isScope = scope => scope === 'all' || UUID.test(scope);
const admin = requireTenantOwnership('tenant_admin');
const staff = requireTenantOwnership('staff','tenant_admin');

router.use((req,res,next) => { res.set('Cache-Control','private, no-store'); next(); }, authenticate);

async function medical(queryFn, tenantId) {
    const { rows: [theme] } = await queryFn('SELECT th.name FROM tenants t JOIN themes th ON th.id=t.theme_id WHERE t.id=$1', [tenantId]);
    return themeKeyForName(theme?.name) === 'health';
}

router.get('/forms', admin, async (req,res) => {
    const id = req.tenant.id;
    const [forms, services, restricted] = await Promise.all([
        query('SELECT scope,definition,updated_at FROM booking_intake_forms WHERE tenant_id=$1 ORDER BY scope', [id]),
        query('SELECT id,name,active FROM services WHERE tenant_id=$1 ORDER BY name', [id]),
        medical(query,id)
    ]);
    res.json({ forms: forms.rows, services: services.rows, restricted });
});

router.put('/forms/:scope', admin, async (req,res) => {
    const scope = req.params.scope, id = req.tenant.id;
    if (!isScope(scope)) return res.status(400).json({ error:'Invalid service.' });
    const definition = normalizeDefinition(req.body);
    await transaction(async client => {
        await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [id]);
        if (await medical(client.query.bind(client),id)) throw Object.assign(new Error('Medical booking pages are limited to appointment details.'), { status: 400 });
        if (scope !== 'all') {
            const { rows } = await client.query('SELECT id FROM services WHERE tenant_id=$1 AND id=$2', [id,scope]);
            if (!rows.length) throw Object.assign(new Error('Service not found.'), { status:404 });
        }
        await client.query(`INSERT INTO booking_intake_forms (tenant_id,scope,definition) VALUES ($1,$2,$3)
            ON CONFLICT (tenant_id,scope) DO UPDATE SET definition=EXCLUDED.definition,updated_at=NOW()`, [id,scope,JSON.stringify(definition)]);
    });
    res.json({ definition });
});

router.delete('/forms/:scope', admin, async (req,res) => {
    const scope = req.params.scope, id = req.tenant.id;
    if (scope === 'all' || !isScope(scope)) return res.status(400).json({ error:'Choose a service override.' });
    await transaction(async client => {
        await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [id]);
        await client.query('DELETE FROM booking_intake_forms WHERE tenant_id=$1 AND scope=$2', [id,scope]);
    });
    res.json({ success:true });
});

router.get('/submissions/:bookingId', staff, async (req,res) => {
    if (!UUID.test(req.params.bookingId)) return res.status(400).json({error:'Invalid booking.'});
    const { rows } = await query('SELECT submission,created_at FROM booking_intake_submissions WHERE tenant_id=$1 AND booking_id=$2', [req.tenant.id,req.params.bookingId]);
    res.json({ intake:rows[0] || null });
});

router.get('/submissions/:bookingId/photos/:photoId', staff, async (req,res) => {
    if (![req.params.bookingId,req.params.photoId].every(v=>UUID.test(v))) return res.status(400).json({error:'Invalid photo.'});
    const { rows:[photo] } = await query('SELECT filename,data FROM booking_intake_photos WHERE tenant_id=$1 AND booking_id=$2 AND id=$3', [req.tenant.id,req.params.bookingId,req.params.photoId]);
    if (!photo) return res.status(404).json({error:'Photo not found.'});
    res.set('X-Content-Type-Options','nosniff').attachment(photo.filename).type('image/jpeg').send(photo.data);
});

router.use((err,req,res,next) => {
    if (res.headersSent) return next(err);
    if (err.status && err.status < 500) return res.status(err.status).json({error:err.message});
    console.error('[BookingIntake]', err.code || err.name);
    res.status(500).json({error:'Unable to complete the questionnaire request.'});
});
module.exports = router;
