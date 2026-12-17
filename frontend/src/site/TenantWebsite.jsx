import NewsletterSignup from './NewsletterSignup';
/**
 * TenantWebsite — the public multi-page website every tenant gets:
 *   /:slug          Home
 *   /:slug/about    About
 *   /:slug/gallery  Gallery
 *   /:slug/book     Booking (the industry booking widget)
 *
 * When loaded with ?preview=1 inside the admin Website Builder, the page
 * accepts draft settings over postMessage (same-origin only) so tenants see
 * every change instantly before publishing.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import s from './TenantWebsite.module.css';
import { SiteSection } from './SiteSections';
import { MusicPlayer, SmartImage } from './SiteMedia';
import { bookingBranding, builderCatalog, FONT_OPTIONS, hexToRgba, isSafeMediaUrl, PAGE_IDS, resolveSite, SECTION_TYPES, siteCssVars } from './siteSchema';
import { getPreset } from './presets';
import { getBookingTheme } from '../themes/registry';
import CustomerReviews from './CustomerReviews';
import { useCart } from './shop/useCart';
import { demoShopApi, liveShopApi } from './shop/shopApi';
import { FeaturedProducts, ProductModal, ShopPage } from './shop/ShopViews';
import { CartDrawer, Checkout, OrderPlaced } from './shop/CartCheckout';
import OrderStatus from './shop/OrderStatus';

const HERO_TYPES = new Set(['hero', 'pageHeader']);

function useGoogleFonts(fonts) {
  const key = fonts.filter((font) => FONT_OPTIONS.includes(font)).sort().join('|');
  useEffect(() => {
    if (!key) return;
    const families = key.split('|').map((font) => `family=${encodeURIComponent(font).replace(/%20/g, '+')}:wght@400;500;600;700`).join('&');
    const href = `https://fonts.googleapis.com/css2?${families}&display=swap`;
    let link = document.getElementById('icss-site-fonts');
    if (!link) {
      link = document.createElement('link');
      link.id = 'icss-site-fonts';
      link.rel = 'stylesheet';
      document.head.appendChild(link);
    }
    if (link.href !== href) link.href = href;
  }, [key]);
}

function useSeo(site, tenant, page, preview) {
  const { name, slug, isDemo } = tenant;
  useEffect(() => {
    const manifest = document.getElementById('tenant-seo');
    if (manifest && !preview && !isDemo) {
      const seo = JSON.parse(manifest.textContent);
      const current = seo.slug === slug && seo.pages[page];
      if (current) {
        document.title = current.title;
        document.querySelector('link[rel="canonical"]')?.setAttribute('href', current.url);
        for (const [selector, value] of [
          ['meta[name="description"]', current.description], ['meta[name="robots"]', current.robots],
          ['meta[property="og:title"]', current.title], ['meta[property="og:description"]', current.description],
          ['meta[property="og:url"]', current.url], ['meta[name="twitter:title"]', current.title],
          ['meta[name="twitter:description"]', current.description]
        ]) document.querySelector(selector)?.setAttribute('content', value);
        return;
      }
    }
    const title = site.seo?.title || [site.brand?.name || name, site.brand?.tagline].filter(Boolean).join(' — ');
    if (title) document.title = title;
    const description = site.seo?.description || site.brand?.tagline;
    if (description) {
      let meta = document.querySelector('meta[name="description"]');
      if (!meta) {
        meta = document.createElement('meta');
        meta.name = 'description';
        document.head.appendChild(meta);
      }
      meta.content = description.slice(0, 300);
    }
  }, [site.seo?.title, site.seo?.description, site.brand?.name, site.brand?.tagline, name, slug, isDemo, page, preview]);
}

function useReveal(rootRef, enabled, deps) {
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const nodes = [...root.querySelectorAll('[data-reveal]')];
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!enabled || reduced || typeof IntersectionObserver === 'undefined') {
      nodes.forEach((node) => node.setAttribute('data-reveal', 'shown'));
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.setAttribute('data-reveal', 'shown');
          observer.unobserve(entry.target);
        }
      });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.08 });
    nodes.forEach((node) => { if (node.getAttribute('data-reveal') !== 'shown') observer.observe(node); });
    return () => observer.disconnect();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

function SocialLinks({ social }) {
  const links = [
    ['instagramUrl', 'Instagram'], ['facebookUrl', 'Facebook'], ['tiktokUrl', 'TikTok'], ['youtubeUrl', 'YouTube'], ['xUrl', 'X']
  ].filter(([key]) => isSafeMediaUrl(social?.[key]));
  if (!links.length) return null;
  return (
    <div className={s.socialLinks}>
      {links.map(([key, label]) => <a key={key} href={social[key]} target="_blank" rel="noreferrer">{label}</a>)}
    </div>
  );
}

export default function TenantWebsite({ tenant, services, themeKey, savedSite, basePath, pageParam, preview = false, overrides = {}, onRequestTheme, demoShop = null, onToggleDemoShop }) {
  const navigate = useNavigate();
  const location = useLocation();
  const rootRef = useRef(null);
  const [draft, setDraft] = useState(null);
  const [highlightId, setHighlightId] = useState(null);
  const [musicCommand, setMusicCommand] = useState(null);
  const [editMode, setEditMode] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  // A public preview query alone does not enable editor controls or instructions.
  const editing = preview && editMode;

  const preset = getPreset(themeKey);
  const site = useMemo(() => {
    const resolved = resolveSite(tenant, preset, draft ?? savedSite);
    if (overrides.name) resolved.brand = { ...resolved.brand, name: overrides.name };
    if (overrides.primary) resolved.style = { ...resolved.style, colors: { ...resolved.style.colors, primary: overrides.primary } };
    return resolved;
  }, [tenant, preset, draft, savedSite, overrides.name, overrides.primary]);

  const visiblePages = site.pages.filter((page) => page.visible);
  const requestedPage = PAGE_IDS.includes(pageParam) ? pageParam : 'home';
  const currentPage = site.pages.find((page) => page.id === requestedPage && (page.visible || editing)) || site.pages[0];
  const onePage = site.layoutMode === 'onepage';

  // ── Online shop (off unless the business switched it on) ─────────────────
  const shopEnabled = tenant.isDemo ? Boolean(demoShop) : Boolean(tenant.shop?.enabled);
  const shopApi = useMemo(() => {
    if (tenant.isDemo) return demoShop ? demoShopApi(demoShop) : null;
    return liveShopApi(tenant.slug);
  }, [tenant.isDemo, tenant.slug, demoShop]);
  const specialPage = pageParam === 'shop' && shopEnabled ? 'shop' : pageParam === 'order' && !tenant.isDemo ? 'order' : null;
  const [shopData, setShopData] = useState(null);
  const [shopError, setShopError] = useState('');
  const [productOpen, setProductOpen] = useState(null);
  const [cartOpen, setCartOpen] = useState(false);
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [placedOrder, setPlacedOrder] = useState(null);
  const cart = useCart(shopEnabled ? tenant.slug : null);
  useEffect(() => {
    if (!shopEnabled || !shopApi) { setShopData(null); return undefined; }
    let active = true;
    setShopError('');
    shopApi.load().then((data) => { if (active) setShopData(data); }).catch((err) => { if (active) setShopError(err.message); });
    return () => { active = false; };
  }, [shopEnabled, shopApi]);
  const shopTitle = shopData?.shop?.title || tenant.shop?.title || 'Shop';
  const quickAdd = useCallback((product) => { cart.add(product, null, 1); setCartOpen(true); }, [cart]);

  useGoogleFonts([site.style.headingFont, site.style.bodyFont]);
  useSeo(site, tenant, currentPage.id, preview);

  // ── Builder bridge (preview only) ─────────────────────────────────────────
  const latest = useRef({});
  latest.current = { tenant, preset, savedSite, currentPage, themeKey };
  useEffect(() => {
    if (!preview || window.parent === window) return undefined;
    const parentWindow = window.parent;
    const send = (message) => parentWindow.postMessage(message, window.location.origin);
    const onMessage = (event) => {
      if (event.origin !== window.location.origin || event.source !== parentWindow) return;
      const data = event.data || {};
      switch (data.type) {
        case 'icss:site-edit-mode':
          setEditMode(data.editing === true);
          break;
        case 'icss:site-update':
          if (data.site && typeof data.site === 'object') setDraft(data.site);
          break;
        case 'icss:site-navigate':
          if (PAGE_IDS.includes(data.page)) latest.current.navigateTo?.(data.page);
          break;
        case 'icss:site-highlight':
          setHighlightId(data.sectionId || null);
          break;
        case 'icss:site-music':
          setMusicCommand({ play: Boolean(data.play), at: Date.now() });
          break;
        case 'icss:site-request-defaults': {
          const { tenant: t, preset: p } = latest.current;
          send({ type: 'icss:site-defaults', defaults: resolveSite(t, p, null), requestId: data.requestId });
          break;
        }
        case 'icss:site-resolve': {
          const { tenant: t, preset: p } = latest.current;
          send({ type: 'icss:site-resolved', resolved: resolveSite(t, p, data.site || null), requestId: data.requestId });
          break;
        }
        case 'icss:site-theme':
          if (onRequestTheme && data.themeKey) onRequestTheme(data.themeKey);
          break;
        default:
      }
    };
    window.addEventListener('message', onMessage);
    const { tenant: t, preset: p, savedSite: saved, currentPage: page } = latest.current;
    send({
      type: 'icss:site-ready',
      themeKey,
      themeLabel: p.label,
      resolved: resolveSite(t, p, saved),
      defaults: resolveSite(t, p, null),
      catalog: builderCatalog(),
      page: page.id,
      serviceCount: services.length
    });
    return () => window.removeEventListener('message', onMessage);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, themeKey]);

  useEffect(() => {
    if (preview && window.parent !== window) window.parent.postMessage({ type: 'icss:site-page', page: currentPage.id }, window.location.origin);
  }, [preview, currentPage.id]);

  useEffect(() => {
    if (!highlightId || !rootRef.current) return;
    const node = rootRef.current.querySelector(`[data-section-id="${CSS.escape(highlightId)}"]`);
    node?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [highlightId, currentPage.id]);

  // ── Navigation ────────────────────────────────────────────────────────────
  const searchFor = useCallback((serviceId) => {
    const params = new URLSearchParams();
    const current = new URLSearchParams(location.search);
    ['preview', 'name', 'primary', 'shop'].forEach((key) => { if (current.get(key)) params.set(key, current.get(key)); });
    if (serviceId) params.set('service', serviceId);
    const text = params.toString();
    return text ? `?${text}` : '';
  }, [location.search]);

  const navigateTo = useCallback((pageId, { serviceId, hash } = {}) => {
    setMenuOpen(false);
    if (onePage && pageId !== 'shop' && !specialPage) {
      const node = document.getElementById(hash || `page-${pageId}`);
      node?.scrollIntoView({ behavior: 'smooth' });
      return;
    }
    const path = pageId === 'home' ? (basePath || '/') : `${basePath}/${pageId}`;
    navigate(`${path}${searchFor(serviceId)}`);
    if (hash) window.setTimeout(() => document.getElementById(hash)?.scrollIntoView({ behavior: 'smooth' }), 120);
  }, [basePath, navigate, onePage, searchFor, specialPage]);

  latest.current.navigateTo = navigateTo;

  const resolveTarget = useCallback((target) => {
    if (target === 'contact') return { page: 'home', hash: 'contact' };
    if (target === 'shop' && shopEnabled) return { page: 'shop' };
    const page = site.pages.find((p) => p.id === target);
    if (page && (page.visible || editing)) return { page: target };
    return { page: target === 'book' ? 'book' : 'home' };
  }, [site.pages, editing, shopEnabled]);

  const SiteLink = useMemo(() => function SiteLinkInner({ target, serviceId, className, children, field, globalField }) {
    const { page, hash } = resolveTarget(target);
    const href = onePage && page !== 'shop' ? `#${hash || `page-${page}`}` : `${page === 'home' ? (basePath || '/') : `${basePath}/${page}`}${hash ? `#${hash}` : ''}`;
    return (
      <a data-site-global={globalField} data-site-field={field} href={href} className={className} onClick={(event) => { event.preventDefault(); navigateTo(page, { serviceId, hash }); }}>
        {children}
      </a>
    );
  }, [resolveTarget, onePage, basePath, navigateTo]);

  useEffect(() => {
    if (!onePage && !highlightId) window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPage.id, onePage, specialPage]);

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 40);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    document.body.style.overflow = menuOpen ? 'hidden' : '';
    return () => { document.body.style.overflow = ''; };
  }, [menuOpen]);

  // ── Booking widget (themed per template) ──────────────────────────────────
  const BookingTheme = getBookingTheme(themeKey);
  const preselectServiceId = new URLSearchParams(location.search).get('service');
  const bookingTenant = useMemo(() => {
    const colors = site.style.colors;
    const sync = site.style.syncBookingColors ? {
      accent: colors.primary,
      accentStrong: colors.primary,
      strongBg: colors.primary,
      buttonText: colors.primaryText,
      accentSoft: hexToRgba(colors.primary, 0.12),
      accentBorder: hexToRgba(colors.primary, 0.22),
      cardSelectedBorder: hexToRgba(colors.primary, 0.45)
    } : {};
    return {
      ...tenant,
      name: site.brand.name || tenant.name,
      embedInSite: true,
      preselectServiceId,
      bookingPolicy: site.policies?.bookingTerms || '',
      branding: { ...tenant.branding, ...bookingBranding(site), customPalette: { ...sync, ...(tenant.branding?.customPalette || {}) } }
    };
  }, [tenant, site, preselectServiceId]);
  const renderBooking = useCallback(() => {
    const Widget = getBookingTheme(themeKey);
    return <Widget tenant={bookingTenant} services={services} />;
  }, [themeKey, bookingTenant, services]);

  const sectionsToRender = onePage
    ? visiblePages.flatMap((page) => page.sections
      .filter((section) => section.visible || editing)
      .filter((section) => page.id === 'home' || section.type !== 'pageHeader')
      .map((section, index) => ({ ...section, ownerPage: page.id, anchor: index === 0 ? `page-${page.id}` : undefined, hiddenSection: !section.visible })))
    : currentPage.sections.filter((section) => section.visible || editing).map((section) => ({ ...section, hiddenSection: !section.visible }));

  useReveal(rootRef, site.style.animations !== false, [currentPage.id, sectionsToRender.length, onePage, site.style.animations]);

  const handleGlobalEdit = editing ? (event) => {
    const global = event.target.closest('[data-site-global]')?.dataset.siteGlobal;
    if (!global) return;
    event.preventDefault();
    event.stopPropagation();
    window.parent.postMessage({ type: 'icss:site-select-global', field: global }, window.location.origin);
  } : undefined;

  const goShop = () => { setCartOpen(false); navigateTo('shop'); };
  const shopLayer = (
    <>
      {productOpen && shopData && <ProductModal product={productOpen} shop={shopData.shop} onClose={() => setProductOpen(null)} onAdd={(p, v, q) => { cart.add(p, v, q); setCartOpen(true); }} />}
      {cartOpen && <CartDrawer cart={cart} shop={shopData?.shop} onClose={() => setCartOpen(false)} onContinue={goShop} onCheckout={() => { setCartOpen(false); setCheckoutOpen(true); }} />}
      {checkoutOpen && shopApi && shopData && (
        <Checkout api={shopApi} cart={cart} shop={shopData.shop} businessName={site.brand.name || tenant.name}
          onClose={() => setCheckoutOpen(false)} onDone={(result) => { setCheckoutOpen(false); setPlacedOrder(result); }} />
      )}
      {placedOrder && (
        <OrderPlaced result={placedOrder} shop={shopData?.shop || {}} demo={Boolean(placedOrder.demo)}
          orderUrl={placedOrder.trackToken ? `${basePath}/order#t=${encodeURIComponent(placedOrder.trackToken)}` : null}
          onClose={() => setPlacedOrder(null)} />
      )}
      {tenant.isDemo && !preview && onToggleDemoShop && (
        <button type="button" className={`${s.demoShopToggle} ${shopEnabled ? s.demoShopToggleOn : ''}`} onClick={onToggleDemoShop} aria-pressed={shopEnabled}>
          <span className={s.demoSwitch} aria-hidden="true"><span /></span>
          <span>{shopEnabled ? 'Online shop: ON' : 'Preview this template with an online shop'}</span>
        </button>
      )}
    </>
  );
  const shopMain = specialPage === 'shop'
    ? <ShopPage data={shopData} loading={!shopData && !shopError} error={shopError} cart={cart} onOpenProduct={setProductOpen} onOpenCart={() => setCartOpen(true)} onQuickAdd={quickAdd} />
    : specialPage === 'order'
      ? <OrderStatus api={shopApi} onShop={shopEnabled ? goShop : null} />
      : null;

  const newsletter = (tenant.newsletter_enabled || tenant.isDemo) &&
    (site.enabled === false || !sectionsToRender.some(section => section.type === 'newsletter' && section.visible))
    ? <NewsletterSignup key={tenant.slug} tenant={tenant} preview={preview} />
    : null;

  // Legacy "booking page only" mode.
  if (site.enabled === false) {
    if (shopMain) {
      return <div ref={rootRef} className={s.site} style={siteCssVars(site.style)}>
        <div className={s.legacyShopBar}>
          <a href={basePath || '/'} onClick={(e) => { e.preventDefault(); navigate(basePath || '/'); }}>← {site.brand.name || tenant.name}</a>
          {shopEnabled && <button type="button" className={s.navCart} onClick={() => setCartOpen(true)} aria-label={`Cart, ${cart.count} items`}>🛒<span className={s.navCartCount}>{cart.count}</span></button>}
        </div>
        {shopMain}
        {shopLayer}
      </div>;
    }
    return <div ref={rootRef} className={s.site} style={siteCssVars(site.style)} data-site-editing={editing ? 'true' : undefined} onClickCapture={handleGlobalEdit}>
      <BookingTheme tenant={{ ...bookingTenant, embedInSite: false }} services={services} />
      {shopEnabled && shopData && <FeaturedProducts data={shopData} onOpenProduct={setProductOpen} onQuickAdd={quickAdd} onVisitShop={goShop} />}
      <CustomerReviews tenant={tenant} preview={preview} />
      {newsletter}
      {shopLayer}
    </div>;
  }

  const firstSection = sectionsToRender[0];
  const navOverHero = !specialPage && site.nav.style === 'transparent' && firstSection && HERO_TYPES.has(firstSection.type);
  const navSolid = !navOverHero || scrolled || menuOpen;
  const brandName = site.brand.name || tenant.name;
  const ctx = { tenant, services, site, preset, fallback: preset.fallback, SiteLink, renderBooking, editing, preview };
  const announcement = site.announcement?.enabled && site.announcement.text;
  // "From our shop" appears on Home after the first content section.
  const showFeatured = shopEnabled && Boolean(shopData) && shopData.shop?.showOnHome !== false && (onePage || currentPage.id === 'home');
  const featuredAfter = Math.min(1, Math.max(0, sectionsToRender.length - 1));

  const postSelect = (section, field) => {
    window.parent.postMessage({ type: 'icss:site-select', sectionId: section.id, page: section.ownerPage || currentPage.id, field }, window.location.origin);
  };

  return (
    <div ref={rootRef} data-site-editing={editing ? 'true' : undefined}
      onClickCapture={handleGlobalEdit} className={`${s.site} ${site.style.mode === 'dark' ? s.siteDark : ''} ${site.style.buttonStyle === 'outline' ? s.btnOutline : ''}`} style={siteCssVars(site.style)}>
      <a href="#main" className={s.skipLink}>Skip to content</a>
      {announcement && (
        <div data-site-global="announcement.text" className={s.announcement}>
          <span>{site.announcement.text}</span>
          {site.announcement.linkLabel && <SiteLink target={site.announcement.target || 'book'} className={s.announcementLink}>{site.announcement.linkLabel} →</SiteLink>}
        </div>
      )}

      <header className={`${s.nav} ${navSolid ? s.navSolid : s.navClear} ${site.nav.sticky !== false ? s.navSticky : ''} ${navOverHero ? s.navOverlay : ''}`}>
        <div className={`${s.container} ${s.navInner}`}>
          <SiteLink globalField="brand.name" target="home" className={s.navBrand}>
            {isSafeMediaUrl(site.brand.logoUrl) && <span data-site-global="brand.logoUrl"><SmartImage src={site.brand.logoUrl} alt={brandName} className={s.navLogo} eager /></span>}
            {(site.brand.showNameWithLogo !== false || !isSafeMediaUrl(site.brand.logoUrl)) && <span>{brandName}</span>}
          </SiteLink>
          <nav className={s.navLinks} aria-label="Main">
            {visiblePages.filter((page) => page.id !== 'book').map((page) => (
              <SiteLink key={page.id} target={page.id} className={`${s.navLink} ${!onePage && !specialPage && currentPage.id === page.id ? s.navLinkActive : ''}`}>{page.label}</SiteLink>
            ))}
            {shopEnabled && <SiteLink target="shop" className={`${s.navLink} ${specialPage === 'shop' ? s.navLinkActive : ''}`}>{shopTitle}</SiteLink>}
          </nav>
          <div className={s.navActions}>
            {shopEnabled && (
              <button type="button" className={s.navCart} onClick={() => setCartOpen(true)} aria-label={`Cart, ${cart.count} item${cart.count === 1 ? '' : 's'}`}>
                <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 7h12l-1.2 12.1a2 2 0 0 1-2 1.9H9.2a2 2 0 0 1-2-1.9z" /><path d="M9 7a3 3 0 0 1 6 0" /></svg>
                {cart.count > 0 && <span className={s.navCartCount}>{cart.count}</span>}
              </button>
            )}
            <SiteLink globalField="nav.bookLabel" target="book" className={`${s.btnPrimary} ${s.navBook}`}>{site.nav.bookLabel || 'Book now'}</SiteLink>
            <button type="button" className={s.menuButton} aria-label={menuOpen ? 'Close menu' : 'Open menu'} aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}>
              <span /><span /><span />
            </button>
          </div>
        </div>
      </header>

      <div className={`${s.mobileMenu} ${menuOpen ? s.mobileMenuOpen : ''}`} aria-hidden={!menuOpen}>
        <nav aria-label="Mobile">
          {visiblePages.map((page) => (
            <SiteLink key={page.id} target={page.id} className={s.mobileMenuLink}>{page.id === 'book' ? (site.nav.bookLabel || page.label) : page.label}</SiteLink>
          ))}
          {shopEnabled && <SiteLink target="shop" className={s.mobileMenuLink}>{shopTitle}</SiteLink>}
        </nav>
        {site.contact.phone && <a className={s.mobileMenuMeta} href={`tel:${site.contact.phone.replace(/[^+0-9]/g, '')}`}>{site.contact.phone}</a>}
        <SocialLinks social={site.social} />
      </div>

      <main id="main" className={s.main}>
        {shopMain}
        {!shopMain && editing && !currentPage.visible && (
          <div className={s.previewNotice}>This page is hidden. Visitors can't see it until you switch it on in Pages.</div>
        )}
        {!shopMain && sectionsToRender.map((section, index) => (
          <div key={section.id} style={{ display: 'contents' }}>
          <div
            key={section.id}
            id={section.anchor}
            data-section-id={section.id}
            onClickCapture={editing ? (event) => {
              event.preventDefault();
              event.stopPropagation();
              const field = event.target.closest('[data-site-field]')?.dataset.siteField;
              const background = section.type === 'hero' ? (section.props.mediaType === 'video' ? 'videoUrl' : section.props.mediaType === 'slideshow' ? 'slides' : section.props.mediaType === 'color' ? 'mediaType' : 'imageUrl') : ['pageHeader', 'cta'].includes(section.type) ? 'imageUrl' : undefined;
              postSelect(section, field || background);
            } : undefined}
            data-reveal={HERO_TYPES.has(section.type) ? 'shown' : 'pending'}
            className={`${s.sectionShell} ${highlightId === section.id ? s.sectionHighlighted : ''} ${section.hiddenSection ? s.sectionHidden : ''}`}
          >
            {editing && (
              <button type="button" className={s.editTag} style={HERO_TYPES.has(section.type) ? { top: 'calc(var(--nav-h) + 10px)' } : undefined} onClick={() => postSelect(section)}>
                ✎ Edit {SECTION_TYPES[section.type]?.label || section.type}{section.hiddenSection ? ' · hidden' : ''}
              </button>
            )}
            <SiteSection section={section} ctx={ctx} />
          </div>
          {showFeatured && index === featuredAfter && <FeaturedProducts data={shopData} onOpenProduct={setProductOpen} onQuickAdd={quickAdd} onVisitShop={goShop} />}
          </div>
        ))}
        {!shopMain && (requestedPage === 'book' || onePage) && <CustomerReviews tenant={tenant} preview={preview} />}
      </main>

      {newsletter}
      <footer data-site-global="footer.text" className={s.footer}>
        <div className={`${s.container} ${s.footerGrid}`}>
          <div>
            <p className={s.footerBrand}>{brandName}</p>
            {site.brand.tagline && <p className={s.footerTagline}>{site.brand.tagline}</p>}
            {site.footer?.text && <p className={s.footerText}>{site.footer.text}</p>}
            <SocialLinks social={site.social} />
          </div>
          <nav className={s.footerLinks} aria-label="Footer">
            {visiblePages.map((page) => <SiteLink key={page.id} target={page.id}>{page.label}</SiteLink>)}
            {shopEnabled && <SiteLink target="shop">{shopTitle}</SiteLink>}
          </nav>
          <div className={s.footerContact}>
            {site.contact.address && <p>{site.contact.address}</p>}
            {site.contact.phone && <a href={`tel:${site.contact.phone.replace(/[^+0-9]/g, '')}`}>{site.contact.phone}</a>}
            {site.contact.email && <a href={`mailto:${site.contact.email}`}>{site.contact.email}</a>}
          </div>
        </div>
        <div className={`${s.container} ${s.footerBottom}`}>
          <span>© {new Date().getFullYear()} {brandName}</span>
          <a href="https://icssbookings.com" target="_blank" rel="noreferrer">Powered by ICSS Bookings</a>
        </div>
      </footer>

      {currentPage.id !== 'book' && !specialPage && (
        <div className={s.mobileBookBar}>
          <SiteLink target="book" className={s.btnPrimary}>{site.nav.bookLabel || 'Book now'}</SiteLink>
        </div>
      )}

      {shopLayer}

      {site.music?.enabled && isSafeMediaUrl(site.music.url) && (
        <MusicPlayer music={site.music} suppressAutoplay={preview} command={musicCommand} />
      )}
    </div>
  );
}
