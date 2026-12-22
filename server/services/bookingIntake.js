const { randomUUID } = require('node:crypto');
const TYPES = new Set(['short', 'long', 'single', 'multiple', 'yesno', 'number', 'date', 'photos']);
const CHOICES = new Set(['single', 'multiple']);
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const MAX_TENANT_BYTES = 100 * 1024 * 1024;
const MAX_PHOTOS = 3;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const reject = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const trimmed = (v, max) => typeof v === 'string' ? v.trim().slice(0, max) : '';

function normalizeDefinition(raw) {
    if (!object(raw) || !Array.isArray(raw.fields) || raw.fields.length > 20) reject('Use up to 20 questions.');
    const title = trimmed(raw.title, 100) || 'Appointment details';
    const ids = new Set();
    const fields = raw.fields.map(f => {
        if (!object(f) || !TYPES.has(f.type)) reject('Choose a supported question type.');
        const label = trimmed(f.label, 180);
        if (!label) reject('Every question needs a label.');
        const id = UUID.test(f.id || '') ? f.id : randomUUID();
        if (ids.has(id)) reject('Question IDs must be unique.');
        ids.add(id);
        let options = [];
        if (CHOICES.has(f.type)) {
            if (!Array.isArray(f.options) || f.options.length > 12) reject('Use 2–12 choices per question.');
            options = f.options.map(v => trimmed(v, 100));
            if (options.length < 2 || options.some(v => !v) || new Set(options).size !== options.length) reject('Enter at least two distinct choices.');
        }
        return { id, label, type: f.type, required: f.required === true, help: trimmed(f.help, 250), options };
    });
    const photoFields = fields.filter(f => f.type === 'photos');
    if (photoFields.length > 1) reject('Use one photo question per form (up to three photos).');
    if (raw.enabled === true && !fields.length) reject('Add a question before publishing.');
    return { title, description: trimmed(raw.description, 500), enabled: raw.enabled === true, fields, version: randomUUID() };
}

async function formForService(query, tenantId, serviceId) {
    const { rows } = await query(`
        SELECT definition FROM booking_intake_forms
        WHERE tenant_id=$1 AND scope IN ('all', $2)
        ORDER BY CASE WHEN scope=$2 THEN 0 ELSE 1 END LIMIT 1
    `, [tenantId, serviceId]);
    return rows[0]?.definition?.enabled ? rows[0].definition : null;
}

// Pure validation and normalized snapshots; only accept answers to the exact published form.
function validateAnswers(form, input, assisted = false) {
    if (!form) {
        if (input != null) reject('This questionnaire has changed. Refresh the booking page.');
        return null;
    }
    // A staff-created phone booking may defer the questionnaire; never silently bypass on public bookings.
    if (assisted && input == null) return null;
    if (!object(input) || input.version !== form.version || !object(input.answers))
        reject('The appointment questions have changed. Refresh the booking page and try again.', 409);
    const answerMap = input.answers;
    const allowed = new Set(form.fields.map(f => f.id));
    if (Object.keys(answerMap).some(k => !allowed.has(k))) reject('Unexpected questionnaire answer.');
    let photoCount = 0, totalBytes = 0;
    const photos = [];
    const answers = form.fields.map(f => {
        let v = Object.hasOwn(answerMap, f.id) ? answerMap[f.id] : null;
        if (typeof v === 'string') v = v.trim();
        const empty = v == null || v === '' || (Array.isArray(v) && !v.length);
        if (empty) {
            if (f.required) reject('Please answer: ' + f.label);
            return { id: f.id, label: f.label, type: f.type, value: null };
        }
        const invalid = () => reject('Check your answer to: ' + f.label);
        if (f.type === 'short' || f.type === 'long') {
            if (typeof v !== 'string' || v.length > (f.type === 'short' ? 300 : 2000)) invalid();
        } else if (f.type === 'single') {
            if (!f.options.includes(v)) invalid();
        } else if (f.type === 'multiple') {
            if (!Array.isArray(v) || v.length > f.options.length || new Set(v).size !== v.length || v.some(x => !f.options.includes(x))) invalid();
        } else if (f.type === 'yesno') {
            if (!['Yes', 'No'].includes(v)) invalid();
        } else if (f.type === 'number') {
            if (typeof v !== 'string' || v.length > 40 || !/^-?\d+(?:\.\d+)?$/.test(v) || !Number.isFinite(Number(v))) invalid();
        } else if (f.type === 'date') {
            if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)) || new Date(v).toISOString().slice(0,10) !== v) invalid();
        } else if (f.type === 'photos') {
            if (!Array.isArray(v) || v.length > MAX_PHOTOS) invalid();
            v = v.map(photo => {
                if (!object(photo) || typeof photo.data !== 'string') invalid();
                const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo.data);
                if (!match || match[2].length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4) reject('Photos must be JPG, PNG or WebP, at most 2 MB each.');
                const bytes = Buffer.from(match[2], 'base64');
                if (!bytes.length || bytes.length > MAX_PHOTO_BYTES || bytes.toString('base64') !== match[2]) reject('Invalid photo encoding.');
                photoCount++; totalBytes += bytes.length;
                if (photoCount > MAX_PHOTOS || totalBytes > MAX_TOTAL_BYTES) reject('Use up to three photos totalling at most 3 MB.');
                const id = randomUUID();
                const filename = (trimmed(photo.name, 100).replace(/[^A-Za-z0-9._ -]/g, '') || 'Photo').replace(/\.[^.]+$/, '') + '.jpg';
                photos.push({ id, filename, bytes, format: match[1] });
                return { id, filename };
            });
        }
        return { id: f.id, label: f.label, type: f.type, value: v };
    });
    return { snapshot: { title: form.title, version: form.version, answers }, photos };
}

async function sanitizePhotos(photos) {
    if (!photos.length) return photos;
    const sharp = require('sharp');
    const outputs = [];
    for (const photo of photos) {
        try {
            const image = sharp(photo.bytes, { limitInputPixels: 20_000_000, failOn: 'error' });
            const meta = await image.metadata();
            if (meta.format !== photo.format || (meta.pages || 1) > 1) reject('Use a valid still image.');
            // Re-encode, strip metadata, cap size and pixels. Never store the original bytes.
            const data = await image.rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 82 }).toBuffer();
            if (data.length > MAX_PHOTO_BYTES) reject('Photo is too large after processing.');
            outputs.push({ id: photo.id, filename: photo.filename, data });
        } catch (err) {
            if (err.status) throw err;
            reject('One of your photos could not be read. Choose a valid JPG, PNG or WebP.');
        }
    }
    return outputs;
}

// Called inside the existing booking transaction, while its tenant row is locked.
async function saveSubmission(client, tenantId, bookingId, validated) {
    if (!validated) return;
    const photos = await sanitizePhotos(validated.photos);
    if (photos.length) {
        const { rows: [usage] } = await client.query('SELECT COALESCE(SUM(size_bytes),0) AS bytes FROM booking_intake_photos WHERE tenant_id=$1', [tenantId]);
        if (Number(usage.bytes) + photos.reduce((n,p) => n+p.data.length,0) > MAX_TENANT_BYTES)
            reject('This business has reached its attachment storage limit. Please contact the business.', 409);
    }
    await client.query('INSERT INTO booking_intake_submissions (booking_id,tenant_id,submission) VALUES ($1,$2,$3)', [bookingId, tenantId, JSON.stringify(validated.snapshot)]);
    for (const photo of photos) {
        await client.query('INSERT INTO booking_intake_photos (id,booking_id,tenant_id,filename,data,size_bytes) VALUES ($1,$2,$3,$4,$5,$6)', [photo.id, bookingId, tenantId, photo.filename, photo.data, photo.data.length]);
    }
}
module.exports = { UUID, normalizeDefinition, formForService, validateAnswers, saveSubmission, sanitizePhotos };
