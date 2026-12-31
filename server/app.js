require('dotenv').config();
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const path = require('path');

const { tenantResolver } = require('./middleware/tenantResolver');
const { rateLimiter } = require('./middleware/rateLimiter');
const { initDatabase } = require('./db/connection');
const { validateEnvironment } = require('./services/environment');

// ─── Route Modules ────────────────────────────────────────────────────────────
const authRoutes        = require('./routes/v1/auth');
const availabilityRoutes = require('./routes/v1/availability');
const bookingRoutes     = require('./routes/v1/bookings');
const orderRoutes       = require('./routes/v1/orders');
const paymentRoutes     = require('./routes/v1/payments');
const adminRoutes       = require('./routes/v1/admin');
const tenantRoutes      = require('./routes/v1/tenants');
const publicRoutes      = require('./routes/v1/public');
const pricingRoutes     = require('./routes/v1/pricing');
const calendarRoutes    = require('./routes/v1/calendar');
const themesRoutes      = require('./routes/v1/themes');
const servicesRoutes    = require('./routes/v1/services');
const platformRoutes    = require('./routes/v1/platform');
const consultations = require('./routes/v1/consultations');
const partnerRoutes     = require('./routes/v1/partners');
const notificationRoutes = require('./routes/v1/notifications');
const manageRoutes       = require('./routes/v1/manage');
const shopRoutes         = require('./routes/v1/shop');

const app = express();
app.set('trust proxy', 1); // Trust first proxy for reverse proxy rate limiting
const PORT = process.env.PORT || 3000;

// ─── Security Headers ─────────────────────────────────────────────────────────
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc:["'self'"],
            scriptSrc:["'self'","'unsafe-inline'",'https://www.paypal.com','https://www.paypalobjects.com','https://www.googletagmanager.com'],
            scriptSrcAttr:["'none'"],
            styleSrc:["'self'","'unsafe-inline'",'https://fonts.googleapis.com','https://cdnjs.cloudflare.com'],
            fontSrc:["'self'",'https://fonts.gstatic.com','https://cdnjs.cloudflare.com','data:'],
            imgSrc:["'self'",'data:','https:','blob:'],
            connectSrc:["'self'",'https://api-m.paypal.com','https://api-m.sandbox.paypal.com','https://www.paypal.com','https://www.google-analytics.com'],
            frameSrc:["'self'",'https://www.paypal.com','https://www.google.com','https://maps.google.com','https://www.youtube-nocookie.com','https://www.youtube.com','https://player.vimeo.com'],
            // Tenant websites use background videos and theme music (uploaded or linked).
            mediaSrc:["'self'",'https:','blob:','data:'],
            objectSrc:["'none'"],baseUri:["'self'"],frameAncestors:["'self'"],
        }
    },
    crossOriginOpenerPolicy: { policy: "same-origin-allow-popups" } // Required for PayPal popup communication
}));

// ─── CORS ─────────────────────────────────────────────────────────────────────
app.use(cors({
    origin: process.env.NODE_ENV === 'production'
        ? [/\.icssbookings\.com$/, /^https:\/\/(www\.)?icssbookings\.com$/]
        : '*',           // Open in dev
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Tenant-ID', 'X-Tenant-Slug', 'X-Platform-Admin-Key', 'X-Impersonation-Session', 'X-Manage-Token'],
    credentials: true
}));

// ─── Custom domains ───────────────────────────────────────────────────────────
// Recognises verified customer hostnames (signed by the Cloudflare Worker) and serves only that
// business's public website there. Ordinary icssbookings.com requests pass straight through.
const { createCustomHostMiddleware } = require('./middleware/customHost');
app.use(createCustomHostMiddleware({
    frontendDist: path.join(__dirname, '../frontend/dist'),
    publicDir: path.join(__dirname, '../public'),
    getSites: () => tenantSites,
    mediaBelongsTo: async (id, tenantId) => {
        const { query } = require('./db/connection');
        const { rows } = await query('SELECT 1 FROM tenant_media WHERE id=$1 AND tenant_id=$2', [id, tenantId]);
        return rows.length > 0;
    },
}));

// ─── Body Parsing ─────────────────────────────────────────────────────────────
// Capture raw body for PayPal webhook signature verification (must come before express.json)
app.use('/api/v1/payments/paypal/webhook', express.raw({ type: 'application/json' }), (req, res, next) => {
    req.rawBody = req.body.toString('utf8');
    req.body = JSON.parse(req.rawBody);
    next();
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ─── Rate Limiting ────────────────────────────────────────────────────────────
app.use('/api/', rateLimiter);
// On a custom domain the newsletter form may only subscribe to that business's own list.
app.use('/api/v1/newsletter/subscribe', (req, res, next) => (
    req.customDomain && req.body?.slug !== req.customDomain.slug ? res.status(403).json({ error: 'Newsletter signup is unavailable.' }) : next()
));
const newsletter = require('./routes/v1/newsletter');
app.use('/api/v1/newsletter', newsletter.publicRouter);
app.use('/api/v1/service-followups', require('./routes/v1/serviceFollowups'));


app.post('/api/v1/whatsapp/webhook', (req,res,next) => require('./services/whatsapp').webhook(req,res).catch(next));

// ─── Tenant Resolution ───────────────────────────────────────────────────────
// Injects req.tenant on every /api/v1/ request
// Platform routes bypass tenant resolution — they operate cross-tenant
app.use('/api/v1', (req, res, next) => {
    // /manage resolves its business from the signed manage link itself.
    if (req.path === '/consultations' || req.path.startsWith('/consultations/') || req.path.startsWith('/platform') || req.path.startsWith('/partners') || req.path === '/manage' || req.path.startsWith('/manage/')) return next();
    tenantResolver(req, res, next);
});

// ─── Static Files (Admin Dashboard + React Frontend) ───────────────────────
app.get(['/platform-setup','/platform-setup.html'], (req,res) => res.redirect(308, '/onboarding'));
app.use('/admin', express.static(path.join(__dirname, '../admin')));

// Website media library (hero video, gallery, theme music). Public + cacheable.
const { serveMedia } = require('./services/media');
app.get('/media/:id', serveMedia);
app.head('/media/:id', serveMedia);

// Legacy static theme mockups now redirect to the live website demo of the same theme.
const { TEMPLATE_FILE_KEYS } = require('./services/siteConfig');
app.get('/Template/:file', (req, res, next) => {
    const key = TEMPLATE_FILE_KEYS[String(req.params.file || '').toLowerCase()];
    if (key && req.query.legacy !== '1') return res.redirect(302, `/demo/${key}`);
    next();
});
app.use('/Template', express.static(path.join(__dirname, '../Template')));

const publicDir = path.join(__dirname, '../public');
const frontendDist = path.join(__dirname, '../frontend/dist');
const { APP_ROUTES } = require('./services/tenantSeo');
const { createTenantSiteHandlers } = require('./routes/tenantSites');
const tenantSites = createTenantSiteHandlers(frontendDist, publicDir);
app.get('/', tenantSites.homepage);
app.get('/sitemap.xml', tenantSites.sitemap);
app.get('/index.html', (req, res) => res.redirect(308, '/'));
app.get('/industries', (req, res) => {
    if (req.path.endsWith('/')) return res.redirect(308, '/industries');
    res.sendFile(path.join(publicDir, 'industries/index.html'));
});
app.get(/^\/industries\/([a-z-]+)(?:\.html|\/)$/, (req, res) => {
    const slug = req.params[0];
    res.redirect(308, slug === 'index' ? '/industries' : `/industries/${slug}`);
});

// Old Empress demo links stay useful after the client site is attached.
app.get(/^\/previews\/(empress-legitimate-cleaning-services(?:\.html)?|empress\/(?:booking|team)(?:\.html)?)\/?$/, tenantSites.empressPreviewRedirect);

// Serve legacy public folder (landing page, legal pages, industry pages, images, etc.) FIRST
app.use('/', express.static(publicDir, {
    extensions: ['html']
}));

// Serve the compiled React application (SPA)
app.use(express.static(frontendDist));

// ─── API Routes ───────────────────────────────────────────────────────────────
app.use('/api/v1/auth',         authRoutes);
app.use('/api/v1/availability', availabilityRoutes);
app.use('/api/v1/bookings',     bookingRoutes);
app.use('/api/v1/orders',       orderRoutes);
app.use('/api/v1/payments/wipay', (req, res) => res.status(410).json({ error: 'WiPay has been retired. Use the tenant PayPal payment link.' }));
app.use('/api/v1/payments',     paymentRoutes);
app.use('/api/v1/admin',        adminRoutes);
app.use('/api/v1/tenants',      tenantRoutes);
app.use('/api/v1/public',       publicRoutes);
app.use('/api/v1/pricing',      pricingRoutes);
app.use('/api/v1/calendar',     calendarRoutes);
app.use('/api/v1/themes',       themesRoutes);
app.use('/api/v1/services',     servicesRoutes);
app.use('/api/v1/invoices', require('./routes/v1/invoices'));
app.use('/api/v1/newsletter', newsletter.adminRouter);
app.use('/api/v1/announcements', require('./routes/v1/announcements').tenantRouter);
app.use('/api/v1/patients', (req,res,next) => require('./routes/v1/patients')(req,res,next));
app.use('/api/v1/clients', require('./routes/v1/clients'));
app.use('/api/v1/booking-intake', require('./routes/v1/bookingIntake'));
app.use('/api/v1/reviews', require('./routes/v1/reviews'));
app.use('/api/v1/consultations', consultations.publicRouter);
app.use('/api/v1/platform/consultations', consultations.staffRouter);
app.use('/api/v1/platform',     platformRoutes);
app.use('/api/v1/partners',     partnerRoutes);
app.use('/api/v1/notifications', notificationRoutes);
app.use('/api/v1/manage',        manageRoutes);
app.use('/api/v1/shop',          shopRoutes);
app.use('/api/v1/custom-domain', require('./routes/v1/customDomain'));

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'ICSS Booking System',
        version: '1.0.0',
        timestamp: new Date().toISOString()
    });
});

// Internal SPA pages and demo templates are excluded before any tenant lookup.
app.get(/^\/demo\/(?:driving-lessons-ja-preview|clarkies-driving-school-preview)(?:\/(?:home|about|gallery|book))?\/?$/, tenantSites.drivingLessonsPreview);
app.get(new RegExp(`^/(?:${APP_ROUTES.join('|')})(?:/|$)`), (req, res) => {
    res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });
    res.sendFile(path.join(frontendDist, 'index.html'));
});

// Public tenant websites get their own HTML metadata before React starts.
app.get(/^\/([a-z0-9-]{2,50})\/(share-card\.png|site-logo\.png|apple-touch-icon\.png)$/, tenantSites.shareCard);
app.get(/^\/([a-z0-9-]{2,50})(?:\/(home|about|gallery|book|shop|order))?\/?$/, tenantSites.tenantPage);

// ─── 404 Handler ──────────────────────────────────────────────
app.use((req, res) => {
    res.status(404).json({ error: 'Route not found', path: req.path });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
    console.error('[ERROR]', err.message, err.stack);
    res.status(err.status || 500).json({
        error: process.env.NODE_ENV === 'production'
            ? 'An internal server error occurred.'
            : err.message
    });
});

// ─── Boot ─────────────────────────────────────────────────────────────────────
const { startCronJobs } = require('./services/cron');
const { initQueue } = require('./services/queue');

async function start() {
    try {
        validateEnvironment();
        await initDatabase();
        // A reserved custom website whose owner signed up before the reservation existed.
        await require('./services/customSites').claimReservedSites(require('./db/connection').transaction)
            .catch(err => console.error('[CustomSites] Reserved websites were not checked:', err.message));
        await require('./services/customSites').claimEmpressSite(require('./db/connection').transaction)
            .catch(err => console.error('[CustomSites] Empress activation failed:', err.message));
        await initQueue();
        app.listen(PORT, () => {
            console.log(`\n🚀 ICSS Booking System running on port ${PORT}`);
            console.log(`   Health:  http://localhost:${PORT}/health`);
            console.log(`   Admin:   http://localhost:${PORT}/admin`);
            console.log(`   API:     http://localhost:${PORT}/api/v1/`);
            console.log(`   Mode:    ${process.env.NODE_ENV || 'development'}\n`);
            startCronJobs();
            require('./services/newsletter').startNewsletterWorker();
            require('./services/serviceFollowups').startServiceFollowupWorker();
            require('./services/whatsapp').startWorker();
            const { initPush, startNotificationJobs } = require('./services/notifications');
            initPush().then((ready) => console.log(ready ? '   Push:    enabled' : '   Push:    unavailable'));
            startNotificationJobs();
            shopRoutes.startShopJobs();
        });
    } catch (err) {
        console.error('❌ Failed to start server:', err.message);
        process.exit(1);
    }
}

if (require.main === module) start();

module.exports = { app, start };
