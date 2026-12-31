const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require('sharp');
const { query } = require('../db/connection');
const { MEDIA_RULES } = require('../services/media');
const {
    CARD_HEIGHT, CARD_WIDTH, brandAssets, buildSiteMetadata, cardBackground, isTenantSlug,
    renderContent, renderHead, renderTenantLinks, renderTenantSitemap, renderHostSitemap, safeJson
} = require('../services/tenantSeo');
const customDomains = require('../services/customDomainService');
const { getCustomDomainConfig } = require('../services/customDomainConfig');
const customSites = require('../services/customSites');

async function findPublicTenant(slug) {
    if (!isTenantSlug(slug)) return null;
    const { rows } = await query(
        `SELECT id, name, slug, branding, site_config, to_jsonb(tenants)->'shop_settings' AS shop_settings, is_test_account, to_jsonb(tenants)->>'custom_site_key' AS custom_site_key, to_jsonb(tenants)->'custom_site_content' AS custom_site_content,
                EXISTS (SELECT 1 FROM services WHERE tenant_id = tenants.id AND active = true) AS has_services
         FROM tenants WHERE slug = $1 AND active = true`, [slug]);
    return rows[0] || null;
}

async function resolveAssets(tenant) {
    const assets = brandAssets(tenant);
    const ids = Object.values(assets).filter(asset => asset?.mediaId).map(asset => asset.mediaId);
    if (!ids.length) return assets;

    const { rows } = await query(
        `SELECT id FROM tenant_media WHERE tenant_id = $1 AND kind = 'image' AND id = ANY($2::uuid[])`,
        [tenant.id, ids]);
    const available = new Set(rows.map(row => row.id));
    return Object.fromEntries(Object.entries(assets).map(([key, asset]) => [key, asset?.mediaId && !available.has(asset.mediaId) ? null : asset]));
}

function notFound(res) {
    return res.status(404).set('X-Robots-Tag', 'noindex').type('html').send('<!doctype html><html lang="en"><title>Page not found</title><h1>Page not found</h1><p>This booking link may have changed.</p><a href="/">ICSS Bookings</a></html>');
}

function createTenantSiteHandlers(frontendDir, publicDir) {
    const indexFile = path.join(frontendDir, 'index.html');
    let htmlPromise;
    const readShell = () => {
        if (!htmlPromise) htmlPromise = fs.readFile(indexFile, 'utf8').catch(error => { htmlPromise = null; throw error; });
        return htmlPromise;
    };

    async function drivingLessonsPreview(req, res) {
        const clarkies = req.path.split('/')[2] === 'clarkies-driving-school-preview';
        const art = clarkies ? 'clarkies' : 'driving-ja';
        const image = `https://icssbookings.com/images/starter-kits/${art}-hero.webp`;
        const title = (clarkies ? 'Clarkie’s Driving School' : 'Driving Lessons JA') + ' | Website Preview';
        const description = clarkies
            ? 'Explore driving courses in Montego Bay, Lucea and Falmouth and try the booking experience.'
            : 'Explore driving lesson packages in Kingston and Portmore and try the booking experience.';
        const head = `<title>${title}</title>
<meta name="robots" content="noindex, nofollow">
<meta name="description" content="${description}">
<meta property="og:type" content="website">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<meta property="og:image" content="${image}">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" type="image/webp" href="/images/starter-kits/${art}-logo.webp">`;
        const html = (await readShell()).replace(/<!-- SITE_HEAD_START -->[\s\S]*?<!-- SITE_HEAD_END -->/, () => head);
        return res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' }).type('html').send(html);
    }

    async function empressPreviewRedirect(req, res, next) {
        const tenant = await findPublicTenant(customSites.EMPRESS_SLUG);
        if (tenant?.custom_site_key !== customSites.EMPRESS_SITE) return next();
        const booking = req.path.startsWith('/previews/empress/booking');
        return res.redirect(308, `/${tenant.slug}${booking ? '/book' : ''}`);
    }

    async function tenantPage(req, res) {
        return renderTenantPage(req, res, { slug: req.params[0], page: req.params[1] || 'home', rawPage: req.params[1] });
    }

    /**
     * Render one website page. On the platform domain the URL is /:slug/:page; on a verified custom
     * domain (host set by the custom-host middleware) it is /:page and the slug comes from the domain.
     */
    async function renderTenantPage(req, res, { slug, page, rawPage, host = null }) {
        const tenant = await findPublicTenant(slug);
        if (!tenant) return notFound(res);

        if (req.query.preview === '1' && !host) {
            return res.set({'X-Robots-Tag': 'noindex, nofollow', 'Cache-Control': 'no-store'}).sendFile(indexFile);
        }
        if (req.path.length > 1 && req.path.endsWith('/') || rawPage === 'home') {
            const queryString = req.originalUrl.slice(req.path.length);
            const prefix = host ? '' : '/' + slug;
            return res.redirect(308, (page === 'home' ? (prefix || '/') : prefix + '/' + page) + queryString);
        }

        // A custom-designed website is one page: its home. Booking, shop and order tracking stay as they are.
        const customSite = customSites.getCustomSite(tenant.custom_site_key);
        if (customSite && !['home', 'book', 'shop', 'order'].includes(page)) {
            const queryString = req.originalUrl.slice(req.path.length);
            return res.redirect(302, (host ? '/' : '/' + slug) + queryString);
        }

        const siteBase = host ? `https://${host}` : await customDomains.tenantSiteBase(tenant);
        const [{ rows: services }, assets, shell] = await Promise.all([
            query('SELECT name, description FROM services WHERE tenant_id = $1 AND active = true ORDER BY name LIMIT 30', [tenant.id]),
            resolveAssets(tenant),
            readShell()
        ]);
        const platformBase = `${getCustomDomainConfig().platformOrigin}/${slug}`;
        const metadata = buildSiteMetadata(tenant, services, assets, { siteBase: siteBase === platformBase ? null : siteBase });
        const pageData = metadata.pages[page];
        if (customSite && page === 'home') {
            const origin = host ? `https://${host}` : getCustomDomainConfig().platformOrigin;
            metadata.pages.home.title = customSite.title(metadata.brand.name);
            metadata.pages.home.description = customSite.description;
            if (!metadata.brand.image) metadata.brand.image = origin + customSite.image;
            const { rows: bookable } = await query('SELECT id, name FROM services WHERE tenant_id = $1 AND active = true ORDER BY created_at', [tenant.id]);
            const html = customSites.renderCustomHome(tenant, {
                key: tenant.custom_site_key, head: renderHead(metadata, 'home', slug), bookUrl: host ? '/book' : `/${slug}/book`, services: bookable,
                logo: assets.logo?.mediaId ? `/media/${assets.logo.mediaId}` : ''
            });
            if (metadata.pages.home.robots.startsWith('noindex')) res.set('X-Robots-Tag', metadata.pages.home.robots);
            return res.set({ 'Cache-Control': 'no-cache', Vary: 'Host' }).type('html').send(html);
        }
        let head = renderHead(metadata, page, slug);
        if (host) head += `\n<script type="application/json" id="tenant-host">${safeJson({ slug, host })}</script>`;
        const initialContent = renderContent(metadata, page);
        const html = shell
            .replace(/<!-- SITE_HEAD_START -->[\s\S]*?<!-- SITE_HEAD_END -->/, () => head)
            .replace('<div id="root"></div>', () => `<div id="root">${initialContent}</div>`);
        if (pageData.robots.startsWith('noindex')) res.set('X-Robots-Tag', pageData.robots);
        // Responses vary by host: never let a shared cache hand one business's page to another domain.
        return res.set({ 'Cache-Control': 'no-cache', Vary: 'Host' }).type('html').send(html);
    }

    /** /sitemap.xml and /robots.txt on a custom domain. */
    async function hostSitemap(req, res, { slug, host }) {
        const { rows } = await query(
            `SELECT slug, is_test_account, site_config, to_jsonb(tenants)->'shop_settings' AS shop_settings,
                    EXISTS (SELECT 1 FROM services WHERE tenant_id = tenants.id AND active = true) AS has_services
             FROM tenants WHERE slug=$1 AND active = true`, [slug]);
        if (!rows[0]) return notFound(res);
        res.set({ 'Cache-Control': 'public, max-age=300', Vary: 'Host' }).type('application/xml').send(renderHostSitemap(rows[0], `https://${host}`));
    }

    function hostRobots(req, res, { host }) {
        res.set({ 'Cache-Control': 'public, max-age=3600', Vary: 'Host' }).type('text/plain')
            .send(`User-agent: *\nAllow: /\nDisallow: /order\nDisallow: /api/\nSitemap: https://${host}/sitemap.xml\n`);
    }

    function hostShell(req, res, { slug, host }) {
        return readShell().then(shell => res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', Vary: 'Host' }).type('html')
            .send(shell.replace('</head>', () => `<script type="application/json" id="tenant-host">${safeJson({ slug, host })}</script></head>`)));
    }

    async function shareCard(req, res) {
        const tenant = await findPublicTenant(req.params[0]);
        if (!tenant) return notFound(res);
        const { logo, share } = await resolveAssets(tenant);
        const touchIcon = req.params[1] === 'apple-touch-icon.png';
        const logoOnly = touchIcon || req.params[1] === 'site-logo.png';
        const asset = logoOnly ? logo : share || logo;
        if (!asset?.mediaId && !asset?.data) return notFound(res);
        let data = asset.data;
        if (asset.mediaId) {
            const { rows } = await query(
                `SELECT data FROM tenant_media WHERE id = $1 AND tenant_id = $2 AND kind = 'image' AND size_bytes <= $3`,
                [asset.mediaId, tenant.id, MEDIA_RULES.image.maxBytes]);
            data = rows[0]?.data;
        }
        if (!data) return notFound(res);

        let card;
        try {
            const source = sharp(data, { limitInputPixels: 25000000 }).autoOrient();
            if (touchIcon) {
                // Phones show transparent corners as black, so the home-screen icon sits on the site's background colour.
                const inner = await source.resize(150, 150, { fit: 'contain', background: '#ffffff00' }).png().toBuffer();
                card = await sharp({ create: { width: 180, height: 180, channels: 3, background: cardBackground(tenant.site_config) } })
                    .composite([{ input: inner, gravity: 'centre' }]).removeAlpha().png().toBuffer();
            } else if (logoOnly) {
                card = await source.resize(192, 192, { fit: 'contain', background: '#ffffff00' }).png().toBuffer();
            } else if (share) {
                card = await source.resize(CARD_WIDTH, CARD_HEIGHT, { fit: 'cover' }).flatten({ background: '#ffffff' }).png().toBuffer();
            } else {
                const logoImage = await source.resize(590, 420, { fit: 'inside' }).png().toBuffer();
                card = await sharp({ create: { width: CARD_WIDTH, height: CARD_HEIGHT, channels: 3, background: cardBackground(tenant.site_config) } })
                    .composite([{ input: logoImage, gravity: 'centre' }]).png().toBuffer();
            }
        } catch {
            // Retain the owned public image if the source cannot be resized.
            return asset.url ? res.set('X-Robots-Tag', 'noindex').redirect(302, asset.url) : notFound(res);
        }
        return res.set({
            'Cache-Control': 'public, max-age=3600',
            'Cross-Origin-Resource-Policy': 'cross-origin'
        }).type('png').send(card);
    }

    async function homepage(req, res, next) {
        try {
            const [html, { rows }] = await Promise.all([
                fs.readFile(path.join(publicDir, 'index.html'), 'utf8'),
                query(`SELECT slug, name, is_test_account,
                             CASE WHEN site_config IS NULL THEN NULL ELSE jsonb_build_object(
                                 'brand', jsonb_build_object('name', site_config->'brand'->'name'),
                                 'seo', jsonb_build_object('noIndex', site_config->'seo'->'noIndex')
                             ) END AS site_config,
                             EXISTS (SELECT 1 FROM services WHERE tenant_id = tenants.id AND active = true) AS has_services
                       FROM tenants WHERE active = true AND is_test_account IS DISTINCT FROM true`)
            ]);
            const links = renderTenantLinks(rows);
            return res.set('Cache-Control', 'no-cache').type('html')
                .send(html.replace('<!-- PUBLIC_TENANT_LINKS -->', () => links));
        } catch (error) {
            console.error('[Homepage tenant links]', error.message);
            return next();
        }
    }

    async function sitemap(req, res) {
        const [marketing, { rows }] = await Promise.all([
            fs.readFile(path.join(publicDir, 'sitemap.xml'), 'utf8'),
            query(`SELECT slug, is_test_account,
                         CASE WHEN site_config IS NULL THEN NULL ELSE jsonb_build_object(
                             'seo', jsonb_build_object('noIndex', site_config->'seo'->'noIndex'),
                             'enabled', site_config->'enabled', 'layoutMode', site_config->'layoutMode',
                             'pages', (SELECT jsonb_agg(jsonb_build_object('id', page->'id', 'visible', page->'visible'))
                                 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(site_config->'pages') = 'array' THEN site_config->'pages' ELSE '[]'::jsonb END) page)
                         ) END AS site_config,
                         EXISTS (SELECT 1 FROM services WHERE tenant_id = tenants.id AND active = true) AS has_services
                   FROM tenants WHERE active = true AND is_test_account IS DISTINCT FROM true ORDER BY slug`)
        ]);
        const live = getCustomDomainConfig().enabled
            ? (await query(`SELECT t.slug FROM tenant_domains d JOIN tenants t ON t.id=d.tenant_id WHERE d.status='active' AND d.suspended_by_platform=false`)).rows.map(row => row.slug)
            : [];
        const entries = renderTenantSitemap(rows, { exclude: new Set(live) });
        const xml = marketing.replace('</urlset>', () => `${entries ? entries + '\n' : ''}</urlset>`);
        res.set('Cache-Control', 'public, max-age=300').type('application/xml').send(xml);
    }

    return { homepage, empressPreviewRedirect, tenantPage, renderTenantPage, hostSitemap, hostRobots, hostShell, shareCard, sitemap, drivingLessonsPreview, notFound };
}

module.exports = { createTenantSiteHandlers };
