/**
 * Booking page for a business with a custom-designed website (server/services/customSites.js).
 * The home page is the bespoke design; this page keeps its colours around the standard booking widget,
 * so dates, times, intake questions and notifications all work as usual.
 */
import { useEffect } from 'react';
import SharedBookingTheme from '../../themes/SharedBookingTheme';
import s from './CustomSiteBooking.module.css';
import { currencyOf, formatMoney, partyRules, servicePriceLabel } from '../../utils/servicePricing';
import { isSafeMediaUrl } from '../siteSchema';

const quoteOnRequest = (service) => {
  if (partyRules(service)) return servicePriceLabel(service);
  return Number(service?.price || 0) > 0 ? `From ${formatMoney(service.price, currencyOf(service))}` : 'Quote on request';
};

const THEME = {
  name: 'custom-tours',
  icon: 'fa-route',
  serviceIcon: 'fa-map-location-dot',
  itemIcon: 'fa-star',
  serviceSectionTitle: 'Choose your experience',
  detailsSectionTitle: 'Your details',
  extraFields: [],
  footerNote: 'Your request goes straight to the business. Pricing and availability are confirmed with you directly.',
  priceFormatter: quoteOnRequest,
  palette: {
    pageBg: '#fafaf5',
    pageAccentA: 'rgba(199, 244, 91, 0.18)',
    pageAccentB: 'rgba(16, 46, 66, 0.08)',
    shellBg: 'rgba(255, 255, 255, 0.86)',
    panelBg: '#ffffff',
    cardBorder: '#dbe4e3',
    inputBorder: '#dbe4e3',
    textMain: '#102e42',
    textSubtle: '#3d5868',
    textMuted: '#617580',
    accent: '#102e42',
    accentStrong: '#09263a',
    accentSoft: 'rgba(16, 46, 66, 0.08)',
    accentBorder: 'rgba(16, 46, 66, 0.2)',
    cardSelectedBorder: 'rgba(103, 146, 26, 0.6)',
    cardBg: '#ffffff',
    cardHover: 'rgba(199, 244, 91, 0.14)',
    cardSelected: 'linear-gradient(180deg, #fbfff0 0%, #f0f8dc 100%)',
    softBg: 'rgba(16, 46, 66, 0.05)',
    shellBorder: 'rgba(16, 46, 66, 0.08)',
    panelBorder: 'rgba(16, 46, 66, 0.08)',
    strongBg: '#102e42',
    strongShadow: '0 14px 28px rgba(16, 46, 66, 0.22)'
  }
};

const CLEANING_THEME = {
  ...THEME,
  name: 'custom-cleaning',
  icon: 'fa-house',
  serviceIcon: 'fa-broom',
  itemIcon: 'fa-spray-can',
  serviceSectionTitle: 'Request General Cleaning',
  detailsSectionTitle: 'Contact and cleaning details',
  dateLabel: 'Choose your preferred date',
  timeLabel: 'Choose your preferred time',
  summaryDateLabel: 'Preferred visit',
  totalLabel: 'Price',
  totalFormatter: (amount, service) => amount > 0 ? formatMoney(amount, currencyOf(service)) : 'Quote on request',
  bookButtonLabel: 'Send cleaning request',
  hideDuration: true,
  footerNote: 'The Empress team will follow up about the scope, price and availability before confirming your visit.',
  palette: {
    ...THEME.palette,
    pageBg: '#f8f7f1', pageAccentA: '#e4ebdd', pageAccentB: '#f0f1e8',
    shellBg: '#fffefa', panelBg: '#fffefa', cardBorder: '#d6ddd1', inputBorder: '#a4b5a8',
    textMain: '#183a30', textSubtle: '#365347', textMuted: '#4d5e53',
    accent: '#173d31', accentStrong: '#123026', accentSoft: '#e4ebdd', accentBorder: '#9caf9d',
    cardSelectedBorder: '#719274', cardHover: '#f0f3eb', cardSelected: '#e4ebdd',
    softBg: '#eff3e9', shellBorder: '#d6ddd1', panelBorder: '#d6ddd1',
    strongBg: '#173d31', strongShadow: '0 14px 28px rgba(23, 61, 49, 0.18)'
  }
};

export default function CustomSiteBooking({ tenant, services, homeHref }) {
  const cleaning = tenant.custom_booking_mode === 'quote';
  const preselectServiceId = new URLSearchParams(window.location.search).get('service')
    || (cleaning ? services.find(service => service.name.toLowerCase() === 'general cleaning')?.id : null);
  useEffect(() => { document.title = `Book with ${tenant.name}`; }, [tenant.name]);
  // The business logo (Website Builder → Your website → Logo); without one, the site's ↗ mark.
  const savedLogo = tenant.site?.brand ? tenant.site.brand.logoUrl : tenant.branding?.logoUrl;
  const logo = isSafeMediaUrl(savedLogo) ? savedLogo : '';
  const bookingTenant = { ...tenant, preselectServiceId, branding: { ...tenant.branding, logoUrl: logo || null } };
  return (
    <div className={cleaning ? `${s.page} ${s.cleaning}` : s.page}>
      <header className={s.bar}>
        <a href={homeHref} className={s.brand}>
          {logo
            ? <img className={s.logo} src={logo} alt="" />
            : <span className={s.symbol} aria-hidden="true">{cleaning ? 'E' : '↗'}</span>}
          <span>{tenant.name}</span>
        </a>
        <a href={homeHref} className={s.back}>← Back to website</a>
      </header>
      <SharedBookingTheme tenant={bookingTenant} services={services} theme={cleaning ? CLEANING_THEME : THEME} />
      <footer className={s.footer}>
        <span>© {new Date().getFullYear()} {tenant.name}</span>
        <a href={homeHref}>{cleaning ? 'Back to the Empress website' : 'Explore tours'}</a>
      </footer>
    </div>
  );
}
