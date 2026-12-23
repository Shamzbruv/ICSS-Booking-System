/**
 * PublicBookingPage — a tenant's public website (Home / About / Gallery / Book).
 *
 * Loads the tenant + services, then hands off to TenantWebsite which renders
 * the published site using the tenant's template preset. ?preview=1 enables
 * the live-preview bridge used by the admin Website Builder.
 */
import { useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router-dom';
import { api } from '../../api';
import s from './PublicBookingPage.module.css';
import TenantWebsite from '../../site/TenantWebsite';
import CustomSiteBooking from '../../site/custom/CustomSiteBooking';
import { resolveThemeKey } from '../../themes/registry';

export default function PublicBookingPage({ hostSlug = null, notFound = false }) {
  const params = useParams();
  // On a custom domain the business comes from the server-verified hostname, never from the URL.
  const slug = hostSlug || params.slug;
  const page = notFound ? 'home' : params.page;
  const location = useLocation();
  const preview = new URLSearchParams(location.search).get('preview') === '1';

  const [tenant, setTenant] = useState(null);
  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [pageError, setPageError] = useState(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setPageError(null);
    Promise.all([api.publicTenant(slug), api.publicServices(slug)])
      .then(([t, svc]) => {
        if (!active) return;
        setTenant(t);
        setServices(svc.services || []);
      })
      .catch((error) => {
        if (!active) return;
        const message = error.status === 429
          ? 'Too many requests. Please wait a few minutes before trying again.'
          : 'This page could not load. Please try again.';
        setPageError(message);
        if (preview && window.parent !== window) {
          window.parent.postMessage({ type: 'icss:site-error', message }, window.location.origin);
        }
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [slug, preview]);

  if (loading) return (
    <div className={s.fullscreen}>
      <div className={s.spinner} />
      <p>Loading…</p>
    </div>
  );

  if (pageError) return (
    <div className={s.fullscreen}>
      <div className={s.errorIcon}>⚠️</div>
      <p>{pageError}</p>
    </div>
  );

  // A custom-designed website: the server renders its home page; booking keeps the same look.
  const homeHref = hostSlug ? '/' : `/${slug}`;
  const customSite = tenant.custom_site && !preview;
  if (customSite && page === 'book') return <CustomSiteBooking tenant={tenant} services={services} homeHref={homeHref} />;
  if (customSite && page !== 'shop' && page !== 'order' && window.location.pathname !== homeHref) {
    window.location.replace(homeHref);
    return <div className={s.fullscreen}><div className={s.spinner} /></div>;
  }

  return (
    <TenantWebsite
      tenant={tenant}
      services={services}
      themeKey={resolveThemeKey(tenant)}
      savedSite={tenant.site}
      basePath={hostSlug ? '' : `/${slug}`}
      pageParam={page}
      preview={preview}
    />
  );
}
