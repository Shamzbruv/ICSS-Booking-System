import React, { useCallback, useEffect, useRef, useState } from 'react';
import styles from './SharedBookingTheme.module.css';
import { api } from '../api';
import BookingIntake, { prepareIntake } from './BookingIntake';
import { currencyOf, formatMoney, partyRules, quoteServicePrice, servicePriceLabel, tierLines, unitSingular } from '../utils/servicePricing';

function buildCalendarWindow(date, time, durationMinutes = 60) {
  const [h, m] = time.split(':').map(Number);
  const [yr, mo, da] = date.split('-').map(Number);
  const start = new Date(yr, mo - 1, da, h, m, 0, 0);
  const end = new Date(start.getTime() + (Math.max(30, Number(durationMinutes) || 60) * 60 * 1000));
  return { start, end };
}

function formatCalendarStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('') + `T${pad(date.getHours())}${pad(date.getMinutes())}00`;
}

function generateICS(serviceName, date, time, durationMinutes, tenantName, location) {
  const { start, end } = buildCalendarWindow(date, time, durationMinutes);
  const uid = `${Date.now()}@icssbookings.com`;
  const ics = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//ICSS Bookings//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTART:${formatCalendarStamp(start)}`,
    `DTEND:${formatCalendarStamp(end)}`,
    `SUMMARY:${serviceName} @ ${tenantName}`,
    `LOCATION:${location || tenantName}`,
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const blob = new Blob([ics], { type: 'text/calendar' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'appointment.ics';
  a.click();
  URL.revokeObjectURL(url);
}

function googleCalUrl(serviceName, date, time, durationMinutes, tenantName, location) {
  const { start, end } = buildCalendarWindow(date, time, durationMinutes);
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: `${serviceName} @ ${tenantName}`,
    dates: `${formatCalendarStamp(start)}/${formatCalendarStamp(end)}`,
    location: location || tenantName,
  });
  return `https://calendar.google.com/calendar/render?${params}`;
}

function defaultPriceFormatter(service) {
  return servicePriceLabel(service);
}

// JMD <-> USD at the platform rate (JMD per US$1), rounded like the server.
function convertMoney(amount, from, to, jmdPerUsd) {
  if (from === to || !(Number(jmdPerUsd) > 0)) return Math.round(Number(amount || 0) * 100) / 100;
  const value = from === 'USD' ? Number(amount) * jmdPerUsd : Number(amount) / jmdPerUsd;
  return Math.round(value * 100) / 100;
}

function formatDisplayDate(dateString) {
  if (!dateString) return 'Choose a date';
  return new Date(`${dateString}T12:00:00`).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric'
  });
}

function formatLongDisplayDate(dateString) {
  if (!dateString) return 'Choose a date';
  const match = String(dateString).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return dateString;

  const [, year, month, day] = match;
  return new Date(Number(year), Number(month) - 1, Number(day), 12, 0, 0).toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric'
  });
}

function getDateInputValue(timeZone) {
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timeZone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const parts = formatter.formatToParts(new Date());
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    if (year && month && day) return `${year}-${month}-${day}`;
  } catch (err) {
    console.warn('[SharedBookingTheme] Falling back to local date input value:', err);
  }

  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function formatDisplayTime(timeString) {
  if (!timeString) return 'Choose a time';
  const [hour, minute] = timeString.split(':').map(Number);
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return date.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit'
  });
}

function formatDuration(minutes) {
  const totalMinutes = Number(minutes || 0);
  if (totalMinutes <= 0) return '0 min';

  const hours = Math.floor(totalMinutes / 60);
  const remainingMinutes = totalMinutes % 60;
  const parts = [];

  if (hours > 0) parts.push(`${hours} hr${hours === 1 ? '' : 's'}`);
  if (remainingMinutes > 0) parts.push(`${remainingMinutes} min`);

  return parts.join(' ');
}

function formatCurrency(amount, currency = 'JMD') {
  const numericAmount = Number(amount || 0);
  if (numericAmount === 0) return 'Free';
  return formatMoney(numericAmount, currency);
}

function normalizeDepositConfig(service) {
  if (!service) return service;
  const depositAmount = Math.max(0, Number(service.deposit_amount || 0));
  const depositType = service.deposit_type === 'percentage' && depositAmount > 100
    ? 'fixed'
    : (service.deposit_type || 'percentage');

  return {
    ...service,
    deposit_type: depositType,
    deposit_amount: depositAmount,
    payment_requirement_type: service.payment_requirement_type || 'none'
  };
}

function calculateRequiredAmount(service) {
  const normalized = normalizeDepositConfig(service);
  const servicePrice = Math.max(0, Number(normalized?.price || 0));
  const requirement = normalized?.payment_requirement_type || 'none';

  if (requirement === 'deposit') {
    const rawAmount = normalized?.deposit_type === 'percentage'
      ? servicePrice * (normalized.deposit_amount / 100)
      : normalized.deposit_amount;
    return Math.min(servicePrice, rawAmount);
  }

  if (requirement === 'full') {
    return servicePrice;
  }

  return 0;
}

const LEGACY_METHOD_LABELS = { paypal: 'PayPal', manual: 'Bank transfer' };

function methodLabel(tenant, key) {
  return tenant.payment_gateways?.[key]?.label || LEGACY_METHOD_LABELS[key] || key;
}

/**
 * Methods the customer can choose for this service (first = preselected). A service locked to one
 * method offers only that; "Business default" offers what the business ticked (checkout_methods).
 */
function offeredPaymentMethods(service, tenant) {
  if (!service) return [];
  if (service.payment_mode && service.payment_mode !== 'tenant_default') return [service.payment_mode];
  if (Array.isArray(tenant.checkout_methods) && tenant.checkout_methods.length) return tenant.checkout_methods;
  return [tenant.default_payment_mode || 'none'];
}

/** A wallet's "open the app" link, with the amount and note filled in where the app supports it. */
function walletPayLink(gateway, amount, note) {
  if (!gateway?.payLink) return null;
  try {
    const url = new URL(gateway.payLink);
    const params = gateway.payLinkParams;
    if (params) {
      Object.entries(params.fixed || {}).forEach(([key, value]) => url.searchParams.set(key, value));
      if (params.amount && amount > 0) url.searchParams.set(params.amount, Number(amount).toFixed(2));
      if (params.note && note) url.searchParams.set(params.note, note);
    }
    return url.toString();
  } catch {
    return null;
  }
}

function walletInstructions(gateway, gatewayLabel, dueLabel) {
  const name = gateway.accountName ? ` (${gateway.accountName})` : '';
  if (gateway.key === 'zelle') return `In your bank's app (or the Zelle app), send ${dueLabel} with Zelle to ${gateway.handle}${name}. Then upload the confirmation screenshot below.`;
  if (gateway.key === 'remittance') return `Send ${dueLabel} through Western Union, MoneyGram or a similar service to ${gateway.handle}${gateway.location ? `, collected in ${gateway.location}` : ''}. Then upload the receipt showing the tracking number (MTCN) below.`;
  if (gateway.key === 'wise') return `Pay ${dueLabel} through ${gateway.accountName ? `${gateway.accountName}'s` : 'the'} Wise payment link (button below), then upload the confirmation screenshot.`;
  if (gateway.payLink) return `Send ${dueLabel} to ${gateway.handle}${name} in ${gatewayLabel} (button below), then upload the confirmation screenshot.`;
  return `Send the payment to ${gateway.handle}${name} in the ${gatewayLabel} app, then upload the confirmation screenshot below.`;
}

function resolvePaymentDetails(service, tenant, chosenMode) {
  if (!service) {
    return {
      mode: 'none',
      requirement: 'none',
      dueToday: 0,
      collectNow: false,
      hasConfigurationIssue: false,
      summaryLabel: null,
      calloutTitle: null,
      calloutCopy: null,
      buttonLabel: 'Complete Booking',
      balanceLater: 0
    };
  }

  const normalizedService = normalizeDepositConfig(service);
  const requirement = normalizedService.payment_requirement_type || 'none';
  const offered = offeredPaymentMethods(normalizedService, tenant);
  const rawMode = offered.includes(chosenMode) ? chosenMode : (offered[0] || 'none');
  const dueToday = calculateRequiredAmount(normalizedService);
  const collectNow = dueToday > 0;
  const gateway = tenant.payment_gateways?.[rawMode] || null;
  const modeAvailable = rawMode === 'paypal'
    ? Boolean(tenant.paypal_payments_enabled)
    : rawMode === 'manual'
      ? Boolean(tenant.manual_payment_enabled)
      : rawMode === 'none'
        ? true
        : Boolean(gateway?.enabled);
  const gatewayLabel = methodLabel(tenant, rawMode);
  const requiresReceipt = rawMode === 'manual' || gateway?.kind === 'receipt';
  const hasConfigurationIssue = collectNow && (!rawMode || rawMode === 'none' || !modeAvailable);
  const balanceLater = Math.max(0, Number(normalizedService.price || 0) - dueToday);
  // A payment link or wallet may charge in a different currency from the service (Lynk is J$ only).
  const serviceCurrency = currencyOf(normalizedService);
  const rate = Number(tenant.jmd_per_usd);
  const chargeCurrency = gateway?.currency && gateway.currency !== serviceCurrency && rate > 0 ? gateway.currency : serviceCurrency;
  const chargeAmount = chargeCurrency === serviceCurrency ? dueToday : convertMoney(dueToday, serviceCurrency, chargeCurrency, rate);
  const dueLabel = chargeCurrency === serviceCurrency
    ? formatCurrency(dueToday, serviceCurrency)
    : `${formatMoney(chargeAmount, chargeCurrency)} (${formatMoney(dueToday, serviceCurrency)} at J$${rate} = US$1)`;
  let payLink = null;

  let summaryLabel = null;
  let calloutTitle = null;
  let calloutCopy = null;
  let buttonLabel = 'Complete Booking';

  if (collectNow) {
    summaryLabel = requirement === 'deposit' ? 'Deposit due today' : 'Payment due today';

    if (rawMode === 'manual' && modeAvailable) {
      calloutTitle = requirement === 'deposit' ? 'Deposit required before confirmation' : 'Payment proof required before confirmation';
      calloutCopy = tenant.bank_transfer_instructions || 'Upload your transfer receipt to submit this booking for review.';
      buttonLabel = requirement === 'deposit' ? 'Submit Deposit' : 'Submit Payment Proof';
    } else if (rawMode === 'paypal' && modeAvailable) {
      calloutTitle = requirement === 'deposit' ? 'PayPal deposit required' : 'Pay securely with PayPal';
      calloutCopy = `${formatCurrency(dueToday, normalizedService.currency || 'JMD')} will be filled in automatically when PayPal opens.`;
      buttonLabel = requirement === 'deposit' ? 'Continue to PayPal Deposit' : 'Continue to PayPal';
    } else if (gateway?.kind === 'link' && modeAvailable) {
      calloutTitle = requirement === 'deposit' ? `${gatewayLabel} deposit required` : `Pay securely with ${gatewayLabel}`;
      calloutCopy = gateway.instructions || `You'll continue to ${gatewayLabel}'s secure checkout to pay ${dueLabel}. Your booking reference is included automatically.`;
      buttonLabel = requirement === 'deposit' ? `Continue to ${gatewayLabel} Deposit` : `Continue to ${gatewayLabel}`;
    } else if (gateway?.kind === 'offline' && modeAvailable) {
      calloutTitle = `Pay ${formatCurrency(dueToday, serviceCurrency)} on site`;
      calloutCopy = `Nothing to pay now. Your booking is confirmed and you pay ${requirement === 'deposit' ? 'the deposit' : formatCurrency(dueToday, serviceCurrency)} in person when you arrive. ${gateway.instructions || ''}`.trim();
      buttonLabel = 'Confirm Booking';
      summaryLabel = requirement === 'deposit' ? 'Deposit due on site' : 'Due on site';
    } else if (gateway?.kind === 'receipt' && modeAvailable) {
      calloutTitle = `Pay ${dueLabel} with ${gatewayLabel}`;
      calloutCopy = walletInstructions(gateway, gatewayLabel, formatMoney(chargeAmount, chargeCurrency)) + (gateway.instructions ? ` ${gateway.instructions}` : '');
      payLink = walletPayLink(gateway, chargeAmount, `${normalizedService.name} booking`);
      buttonLabel = requirement === 'deposit' ? 'Submit Deposit' : 'Submit Payment Proof';
    } else {
      calloutTitle = 'Payment setup needed';
      calloutCopy = 'This service requires payment before booking, but the payment method is not available right now.';
      buttonLabel = 'Payment unavailable';
    }
  }

  return {
    mode: rawMode,
    requirement,
    dueToday,
    collectNow,
    hasConfigurationIssue,
    summaryLabel,
    calloutTitle,
    calloutCopy,
    buttonLabel,
    balanceLater,
    gatewayLabel,
    requiresReceipt,
    offered: collectNow ? offered.filter((key) => key && key !== 'none') : [],
    gateway,
    payLink
  };
}

// Demo sites (landing page playground) get believable sample slots.
function buildDemoSlots(dateString) {
  const day = new Date(`${dateString}T12:00:00`).getDay();
  const times = ['09:00', '09:45', '10:30', '11:15', '13:00', '14:30', '15:15', '16:00', '17:30'];
  return times
    .filter((_, index) => (index + day) % 4 !== 0)
    .map((time) => ({ time, label: formatDisplayTime(time), available: true }));
}

function IconGlyph({ kind, className }) {
  const paths = {
    brand: 'M6 3.75A2.25 2.25 0 0 0 3.75 6v12A2.25 2.25 0 0 0 6 20.25h12A2.25 2.25 0 0 0 20.25 18V9.31a2.25 2.25 0 0 0-.659-1.591l-3.31-3.31A2.25 2.25 0 0 0 14.69 3.75H6Zm3 3a.75.75 0 0 1 .75-.75h3.75a.75.75 0 0 1 .75.75v2.25a.75.75 0 0 1-.75.75H9.75A.75.75 0 0 1 9 9V6.75Zm3 5.25a3.75 3.75 0 1 1 0 7.5 3.75 3.75 0 0 1 0-7.5Z',
    service: 'M4.5 6.75A2.25 2.25 0 0 1 6.75 4.5h10.5a2.25 2.25 0 0 1 2.25 2.25v10.5a2.25 2.25 0 0 1-2.25 2.25H6.75A2.25 2.25 0 0 1 4.5 17.25V6.75Zm3 1.5a.75.75 0 0 0 0 1.5h9a.75.75 0 0 0 0-1.5h-9Zm0 3.75a.75.75 0 0 0 0 1.5h9a.75.75 0 0 0 0-1.5h-9Zm0 3.75a.75.75 0 0 0 0 1.5h5.25a.75.75 0 0 0 0-1.5H7.5Z',
    item: 'M12 3.75 14.52 8.85l5.63.82-4.08 3.98.96 5.61L12 16.61l-5.03 2.65.96-5.61-4.08-3.98 5.63-.82L12 3.75Z',
    location: 'M12 21s6-5.686 6-11.143C18 6.07 15.314 3.75 12 3.75S6 6.07 6 9.857C6 15.314 12 21 12 21Zm0-8.25a2.893 2.893 0 1 0 0-5.786 2.893 2.893 0 0 0 0 5.786Z',
    calendar: 'M7.5 3.75a.75.75 0 0 1 .75.75V6h6V4.5a.75.75 0 0 1 1.5 0V6h.75A2.25 2.25 0 0 1 19.5 8.25v9A2.25 2.25 0 0 1 17.25 19.5H6.75A2.25 2.25 0 0 1 4.5 17.25v-9A2.25 2.25 0 0 1 6.75 6h.75V4.5a.75.75 0 0 1 .75-.75Zm9.75 6H6v7.5a.75.75 0 0 0 .75.75h10.5a.75.75 0 0 0 .75-.75v-7.5Z',
    details: 'M12 3.75a4.125 4.125 0 1 1 0 8.25 4.125 4.125 0 0 1 0-8.25ZM5.25 18A5.25 5.25 0 0 1 10.5 12.75h3A5.25 5.25 0 0 1 18.75 18v.75H5.25V18Z',
    check: 'M16.28 8.97a.75.75 0 1 0-1.06-1.06l-4.47 4.47-1.97-1.97a.75.75 0 1 0-1.06 1.06l2.5 2.5a.75.75 0 0 0 1.06 0l5-5Z'
  };

  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d={paths[kind] || paths.service} />
    </svg>
  );
}

function readFileAsDataUrl(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = () => resolve(reader.result);
  });
}

function normalizeOptions(options, tenant) {
  const resolved = typeof options === 'function' ? options(tenant) : (options || []);
  return resolved
    .filter((option) => option && option.label)
    .map((option) => ({
      value: option.value ?? option.label,
      label: option.label
    }));
}

function buildThemeVars(palette) {
  return {
    '--theme-page-bg': palette.pageBg,
    '--theme-page-accent-a': palette.pageAccentA,
    '--theme-page-accent-b': palette.pageAccentB,
    '--theme-shell-bg': palette.shellBg,
    '--theme-shell-border': palette.shellBorder,
    '--theme-shell-shadow': palette.shellShadow,
    '--theme-panel-bg': palette.panelBg,
    '--theme-panel-border': palette.panelBorder,
    '--theme-panel-shadow': palette.panelShadow,
    '--theme-card-bg': palette.cardBg,
    '--theme-card-border': palette.cardBorder,
    '--theme-card-hover': palette.cardHover,
    '--theme-card-selected': palette.cardSelected,
    '--theme-card-selected-border': palette.cardSelectedBorder,
    '--theme-soft-bg': palette.softBg,
    '--theme-strong-bg': palette.strongBg,
    '--theme-strong-shadow': palette.strongShadow,
    '--theme-input-bg': palette.inputBg,
    '--theme-input-border': palette.inputBorder,
    '--theme-text-main': palette.textMain,
    '--theme-text-subtle': palette.textSubtle,
    '--theme-text-muted': palette.textMuted,
    '--theme-accent': palette.accent,
    '--theme-accent-strong': palette.accentStrong,
    '--theme-accent-soft': palette.accentSoft,
    '--theme-accent-border': palette.accentBorder,
    '--theme-button-text': palette.buttonText || '#ffffff',
  };
}

function defaultBuildNotes({ selectedOption, extraState, fields, addonItems }) {
  const lines = [];

  if (selectedOption?.noteLabel) {
    lines.push(`${selectedOption.noteLabel}: ${selectedOption.label}`);
  }

  fields.forEach((field) => {
    const value = extraState[field.name];
    if (!field.noteLabel || value === '' || value === null || value === undefined) return;
    lines.push(`${field.noteLabel}: ${value}`);
  });

  if (addonItems.length > 0) {
    lines.push(`Add-ons: ${addonItems.map((item) => item.name).join(', ')}`);
  }

  return lines.join('\n') || null;
}

function FieldControl({ field, value, onChange }) {
  if (field.type === 'textarea') {
    return (
      <textarea
        required={field.required}
        value={value}
        onChange={(e) => onChange(field.name, e.target.value)}
        placeholder={field.placeholder || ''}
        rows={field.rows || 4}
      />
    );
  }

  if (field.type === 'select') {
    return (
      <select required={field.required} value={value} onChange={(e) => onChange(field.name, e.target.value)}>
        {(field.options || []).map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    );
  }

  return (
    <input
      type={field.type || 'text'}
      required={field.required}
      value={value}
      onChange={(e) => onChange(field.name, e.target.value)}
      placeholder={field.placeholder || ''}
    />
  );
}

export default function SharedBookingTheme({ tenant, services, theme }) {
  const palette = {
    pageBg: '#f8f4f6',
    pageAccentA: 'rgba(166, 112, 130, 0.18)',
    pageAccentB: 'rgba(215, 198, 204, 0.2)',
    shellBg: 'rgba(255, 255, 255, 0.8)',
    shellBorder: 'rgba(77, 50, 61, 0.08)',
    shellShadow: '0 24px 50px rgba(53, 31, 40, 0.08)',
    panelBg: 'rgba(255, 255, 255, 0.94)',
    panelBorder: 'rgba(77, 50, 61, 0.08)',
    panelShadow: '0 18px 36px rgba(53, 31, 40, 0.05)',
    cardBg: '#ffffff',
    cardBorder: '#e7d8de',
    cardHover: 'rgba(166, 112, 130, 0.1)',
    cardSelected: 'linear-gradient(180deg, #fff8fa 0%, #f8edf2 100%)',
    cardSelectedBorder: 'rgba(139, 82, 104, 0.36)',
    softBg: 'rgba(166, 112, 130, 0.08)',
    strongBg: 'linear-gradient(180deg, #9f5e76 0%, #82485d 100%)',
    strongShadow: '0 16px 28px rgba(130, 72, 93, 0.24)',
    inputBg: '#ffffff',
    inputBorder: '#e7d8de',
    textMain: '#24161d',
    textSubtle: '#573745',
    textMuted: '#8d7280',
    accent: '#8b5268',
    accentStrong: '#724356',
    accentSoft: 'rgba(139, 82, 104, 0.12)',
    accentBorder: 'rgba(139, 82, 104, 0.18)',
    ...theme.palette,
    ...(tenant.branding?.customPalette || {})
  };

  const optionConfig = theme.preferenceField
    ? { ...theme.preferenceField, options: normalizeOptions(theme.preferenceField.options, tenant) }
    : null;
  const resolvedFields = (theme.extraFields || []).map((field) => ({
    ...field,
    options: field.type === 'select' ? normalizeOptions(field.options, tenant) : field.options
  }));
  const addonItems = typeof theme.addons?.items === 'function' ? theme.addons.items(tenant) : (theme.addons?.items || []);
  const themeVars = buildThemeVars(palette);
  const tenantTimezone = tenant.branding?.timezone || 'America/Jamaica';
  const embedded = Boolean(tenant.embedInSite);
  const isDemo = Boolean(tenant.isDemo);
  const todayInputValue = getDateInputValue(tenantTimezone);

  const pickInitialService = () => services.find((service) => service.id === tenant.preselectServiceId) || services[0] || null;
  const [selectedService, setSelectedService] = useState(pickInitialService);
  // Group pricing: how many people, per service (starts at the service's minimum).
  const [partySizes, setPartySizes] = useState({});
  // The payment method the customer picked (when the business offers more than one).
  const [paymentChoice, setPaymentChoice] = useState('');
  const [partyDraft, setPartyDraft] = useState(null);
  const groupRules = partyRules(selectedService);
  const partySize = groupRules ? (partySizes[selectedService.id] ?? groupRules.min) : null;
  const setPartySize = (value) => {
    if (!groupRules) return;
    const next = Math.min(groupRules.max, Math.max(groupRules.min, Math.round(Number(value) || groupRules.min)));
    setPartySizes((previous) => ({ ...previous, [selectedService.id]: next }));
  };
  const quote = selectedService ? quoteServicePrice(selectedService, partySize) : null;
  // The service with its price for this booking (the group total when priced by people).
  // Totals, deposits and theme summaries use it; the server works the same price out again.
  const pricedService = selectedService && quote ? { ...selectedService, price: quote.total } : selectedService;
  const serviceCurrency = currencyOf(selectedService);
  const intakeForm = !theme.privacyNotice && !isDemo ? selectedService?.intake_form : null;
  const intakeKey = selectedService?.id + ':' + intakeForm?.version;
  const [intakeDraft, setIntakeDraft] = useState({ key: '', answers: {} });
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const intakeAnswers = intakeDraft.key === intakeKey ? intakeDraft.answers : {};
  const updateIntake = (id, value) => setIntakeDraft(previous => ({
    key: intakeKey, answers: { ...(previous.key === intakeKey ? previous.answers : {}), [id]: value }
  }));
  const [selectedDate, setSelectedDate] = useState(() => getDateInputValue(tenant.branding?.timezone || 'America/Jamaica'));
  const [selectedTime, setSelectedTime] = useState(null);
  const [isAfterHoursRequest, setIsAfterHoursRequest] = useState(false);
  const [afterHours, setAfterHours] = useState({ enabled: Boolean(tenant.after_hours_requests_enabled), fee: Number(tenant.after_hours_fee || 0), currency: tenant.after_hours_fee_currency });
  const [availability, setAvailability] = useState([]);
  const [availabilityMessage, setAvailabilityMessage] = useState('');
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [confirmModal, setConfirmModal] = useState(null);
  const [noticeModal, setNoticeModal] = useState(null);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [receiptImage, setReceiptImage] = useState(null);
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [whatsappOptIn, setWhatsappOptIn] = useState(false);
  const [hasDateInteraction, setHasDateInteraction] = useState(false);
  const [selectedOption, setSelectedOption] = useState(optionConfig?.options?.[0] || null);
  const [selectedAddons, setSelectedAddons] = useState(new Set());
  const [extraState, setExtraState] = useState(() => Object.fromEntries(
    resolvedFields.map((field) => [field.name, field.defaultValue ?? (field.type === 'select' ? field.options?.[0]?.value || '' : '')])
  ));
  const dateInputRef = useRef(null);
  const selectedTimeRef = useRef(null);

  useEffect(() => {
    setSelectedService(services.find((service) => service.id === tenant.preselectServiceId) || services[0] || null);
  }, [services, tenant.preselectServiceId]);

  useEffect(() => {
    setSelectedDate((current) => (!current || current < todayInputValue ? todayInputValue : current));
  }, [todayInputValue, tenant.slug]);

  useEffect(() => {
    setSelectedOption(optionConfig?.options?.[0] || null);
  }, [optionConfig?.options]);

  useEffect(() => {
    setExtraState(Object.fromEntries(
      resolvedFields.map((field) => [field.name, field.defaultValue ?? (field.type === 'select' ? field.options?.[0]?.value || '' : '')])
    ));
  }, [tenant.slug, theme.name]);

  useEffect(() => {
    selectedTimeRef.current = selectedTime;
  }, [selectedTime]);

  const refreshAvailability = useCallback(({ background = false } = {}) => {
    if (!selectedDate || !selectedService) return;

    if (!background) {
      setLoadingSlots(true);
      setAvailabilityMessage('');
    }

    if (isDemo) {
      setAvailability(buildDemoSlots(selectedDate));
      setAvailabilityMessage('');
      setLoadingSlots(false);
      return;
    }

    api.publicAvailability(tenant.slug, selectedDate, selectedService.id)
      .then((data) => {
        setAfterHours(data.afterHours || { enabled: false, fee: 0 });
        const availableSlots = (data.slots || []).filter((slot) => slot.available);
        const nextMessage = data.dayBlocked
          ? (data.message || theme.unavailableDateAlert || 'This date is unavailable.')
          : (availableSlots.length === 0 ? (data.message || theme.noSlotsText || 'No slots available for this date.') : '');
        const selectedTimeStillAvailable = isAfterHoursRequest || (selectedTimeRef.current
          ? availableSlots.some((slot) => slot.time === selectedTimeRef.current)
          : true);

        setAvailability(data.slots || []);
        setAvailabilityMessage(nextMessage);
        setSelectedTime((current) => isAfterHoursRequest || availableSlots.some((slot) => slot.time === current) ? current : null);

        if (!selectedTimeStillAvailable && selectedTimeRef.current) {
          setNoticeModal({
            title: theme.timeUnavailableTitle || 'Time No Longer Available',
            message: theme.timeUnavailableText || 'That time was just booked and has been removed. Please choose another available time.'
          });
        } else if (!background && hasDateInteraction && nextMessage && (data.dayBlocked || availableSlots.length === 0)) {
          setNoticeModal({
            title: theme.unavailableDateTitle || 'Date Unavailable',
            message: nextMessage
          });
        }
      })
      .catch((err) => {
        console.error('[Availability]', err.message);
        setAvailability([]);
        setAvailabilityMessage(theme.availabilityErrorText || 'We could not load availability for this date.');
      })
      .finally(() => {
        if (!background) setLoadingSlots(false);
      });
  }, [
    hasDateInteraction,
    isAfterHoursRequest,
    isDemo,
    selectedDate,
    selectedService,
    tenant.slug,
    theme.availabilityErrorText,
    theme.noSlotsText,
    theme.timeUnavailableText,
    theme.timeUnavailableTitle,
    theme.unavailableDateAlert,
    theme.unavailableDateTitle
  ]);

  useEffect(() => {
    refreshAvailability();
  }, [refreshAvailability]);

  useEffect(() => {
    if (!selectedDate || !selectedService || isDemo) return undefined;

    const intervalId = window.setInterval(() => {
      refreshAvailability({ background: true });
    }, 10000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshAvailability({ background: true });
      }
    };

    window.addEventListener('focus', handleVisibility);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', handleVisibility);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [refreshAvailability, selectedDate, selectedService, isDemo]);

  const selectedAddonItems = addonItems.filter((item) => selectedAddons.has(item.id));
  const priceFormatter = theme.priceFormatter || defaultPriceFormatter;
  const baseTotal = pricedService ? Number(pricedService.price || 0) : 0;
  const addonsTotal = selectedAddonItems.reduce((sum, item) => sum + Number(item.price || 0), 0);
  const normalTotal = theme.calculateTotal
    ? theme.calculateTotal({ selectedService: pricedService, selectedAddonItems, addonItems, extraState })
    : baseTotal + addonsTotal;
  // The after-hours fee is set in J$ or US$; it is shown (and the server stores it) in the service's currency.
  const afterHoursFeeCurrency = (afterHours.currency || tenant.after_hours_fee_currency) === 'USD' ? 'USD' : 'JMD';
  const afterHoursFee = convertMoney(afterHours.fee || 0, afterHoursFeeCurrency, serviceCurrency, Number(tenant.jmd_per_usd));
  const totalAmount = normalTotal + (isAfterHoursRequest ? afterHoursFee : 0);
  const paymentDetails = resolvePaymentDetails(pricedService, tenant, paymentChoice);
  const needsReceipt = paymentDetails.collectNow && paymentDetails.requiresReceipt && !paymentDetails.hasConfigurationIssue;

  const handleExtraFieldChange = (nameToSet, value) => {
    setExtraState((prev) => ({ ...prev, [nameToSet]: value }));
  };

  const showNotice = (message, title = theme.noticeTitle || 'Booking Notice') => {
    setNoticeModal({ title, message });
  };

  const openDatePicker = () => {
    const input = dateInputRef.current;
    if (!input) return;
    if (typeof input.showPicker === 'function') input.showPicker();
    input.focus();
  };

  const toggleAddon = (addonId) => {
    setSelectedAddons((prev) => {
      const next = new Set(prev);
      if (next.has(addonId)) next.delete(addonId);
      else next.add(addonId);
      return next;
    });
  };

  const handleBooking = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!selectedService) {
      showNotice(theme.emptyServicesText || 'No services are currently available.');
      return;
    }
    if (!selectedTime) {
      showNotice(theme.selectTimeAlert || 'Please select a time.');
      return;
    }
    const fieldError = theme.validateFields?.(extraState);
    if (fieldError) { showNotice(fieldError); return; }
    if (!termsAccepted) {
      showNotice('Please tick the box to accept the ICSS Bookings Terms & Conditions and the booking policy before booking.', 'Accept the terms to continue');
      return;
    }
    if (isDemo) {
      showNotice('This is a live demo, so no booking was created. Your customers will see their confirmation here.', 'Demo booking');
      return;
    }
    if (needsReceipt && !receiptImage) {
      showNotice(theme.receiptRequiredAlert || 'Please attach your bank transfer receipt.');
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    try {
    let receiptBase64 = null;
    if (receiptImage) {
      receiptBase64 = await readFileAsDataUrl(receiptImage);
    }

    const notes = theme.buildNotes
      ? theme.buildNotes({
          tenant,
          selectedService,
          selectedDate,
          selectedTime,
          selectedOption,
          extraState,
          selectedAddonItems
        })
      : defaultBuildNotes({
          selectedOption,
          extraState,
          fields: resolvedFields,
          addonItems: selectedAddonItems
        });

      const intake = await prepareIntake(intakeForm, intakeAnswers);
      const res = await api.publicCreateBooking(tenant.slug, {
        service_id: selectedService.id,
        party_size: groupRules ? partySize : undefined,
        intake,
        date: selectedDate,
        time: selectedTime,
        name,
        email,
        phone,
        notes,
        receipt_image: receiptBase64,
        payment_method: paymentDetails.collectNow && paymentDetails.mode !== 'none' ? paymentDetails.mode : undefined,
        after_hours_request: isAfterHoursRequest,
        terms_accepted: termsAccepted,
        whatsapp_opt_in: tenant.whatsapp_available === true && whatsappOptIn,
        whatsapp_terms_version: whatsappOptIn ? tenant.whatsapp_terms_version : undefined
      });
      setIntakeDraft({ key: '', answers: {} });
      setTermsAccepted(false);
      setWhatsappOptIn(false);
      const appointment = {
        service: quote?.note ? `${selectedService.name} (${quote.note})` : selectedService.name,
        date: selectedDate,
        time: selectedTime,
        duration: selectedService.duration_minutes,
        whatsappStatus: res.booking?.whatsapp_status
      };

      if (res.checkoutUrl && res.paymentGateway && res.paymentGateway.key !== 'paypal') {
        const gatewayAmount = res.paymentGateway.chargeCurrency
          ? formatCurrency(res.paymentGateway.chargeAmount, res.paymentGateway.chargeCurrency)
          : formatCurrency(res.paymentGateway.amount, res.paymentGateway.currency);
        setConfirmModal({
          ...appointment,
          status: 'pending_payment',
          title: `Continue to ${res.paymentGateway.label}`,
          text: `${res.paymentGateway.chargeNote ? `${res.paymentGateway.chargeNote} ` : ''}Pay ${gatewayAmount} on ${res.paymentGateway.label}'s secure checkout. If the amount isn't filled in, enter it exactly and use reference ${res.paymentGateway.reference}. Your booking stays pending until the business verifies the payment.`,
          checkoutUrl: res.checkoutUrl,
          gatewayLabel: res.paymentGateway.label,
          paypalAmount: gatewayAmount,
          reference: res.paymentGateway.reference
        });
      } else if (res.checkoutUrl) {
        const conversion = res.paypalConversion;
        const source = conversion
          ? formatCurrency(conversion.sourceAmount, conversion.sourceCurrency)
          : formatCurrency(paymentDetails.dueToday, serviceCurrency);
        const usd = conversion ? formatMoney(conversion.usdAmount, 'USD') : 'the USD amount shown';
        setConfirmModal({
          ...appointment,
          status: 'pending_payment',
          title: 'Continue to PayPal',
          text: `${source} has been converted to ${usd} for PayPal. Open PayPal below, complete payment, then return to this screen. Your booking remains pending until the business verifies the payment.`,
          checkoutUrl: res.checkoutUrl,
          sourceAmount: source,
          paypalAmount: usd,
          rate: conversion?.jmdPerUsd
        });
      } else {
        setConfirmModal({
          ...appointment,
          status: res.booking?.status || 'confirmed',
          title: res.booking?.status === 'pending_quote_confirmation'
            ? 'Cleaning request received'
            : res.booking?.status === 'pending_after_hours_confirmation'
            ? 'After-hours Request Sent'
            : res.booking?.status === 'pending_manual_confirmation'
            ? (paymentDetails.requirement === 'deposit' ? 'Deposit Submitted' : 'Payment Submitted')
            : (theme.confirmationTitle || 'Booking Confirmed'),
          text: res.booking?.status === 'pending_quote_confirmation'
            ? 'Empress will review your request and follow up about the scope, pricing and availability before confirming a visit.'
            : res.booking?.status === 'pending_after_hours_confirmation'
            ? (needsReceipt
              ? 'Your requested time and payment receipt are pending review. The business will confirm the appointment after both are approved.'
              : 'Your requested time is pending approval. The business will confirm whether it is available.')
            : res.booking?.status === 'pending_manual_confirmation'
            ? 'Your booking is pending review. We will confirm it once your payment receipt is approved.'
            : res.paymentGateway?.kind === 'offline'
            ? `Please pay ${formatCurrency(res.paymentGateway.amount, res.paymentGateway.currency)} on site when you arrive. ${res.paymentGateway.instructions || ''} A confirmation email is on its way.`.replace(/\s+/g, ' ')
            : (theme.confirmationText || 'A confirmation email is on its way with all of your appointment details.')
        });
      }
    } catch (err) {
      showNotice(err.message || 'Failed to complete booking.', theme.errorTitle || 'Unable to Complete Booking');
    } finally { submittingRef.current = false; setSubmitting(false); }
  };

  const summaryRows = theme.summaryRows
    ? theme.summaryRows({
        selectedService: pricedService,
        selectedDate,
        selectedTime,
        selectedOption,
        extraState,
        selectedAddonItems,
        totalAmount,
        priceFormatter
      })
    : [];

  return (
    <>
      <div className={`${styles.wrapper} ${embedded ? styles.embedded : ''}`} style={themeVars}>
        <div className={styles.shell}>
          <div className={styles.header} hidden={embedded}>
            <div className={styles.brand}>
              <div data-site-global="brand.logoUrl" className={styles.brandIcon}>
                {tenant.branding?.logoUrl
                  ? <img src={tenant.branding.logoUrl} alt={tenant.name} style={{ width: '100%', height: '100%', objectFit: 'contain', padding: '4px', boxSizing: 'border-box', borderRadius: 'inherit' }} />
                  : <IconGlyph kind="brand" className={styles.iconGlyph} />}
              </div>
              <div className={styles.brandText}>
                <h1 data-site-global="brand.name">{tenant.name}</h1>
                {tenant.branding?.bookingTagline && (
                  <p data-site-global="brand.tagline" className={styles.brandTagline}>{tenant.branding.bookingTagline}</p>
                )}
                {tenant.branding?.location && (
                  <div data-site-global="contact.address" className={styles.brandLocation}>
                    <IconGlyph kind="location" className={styles.inlineIcon} />
                    <span>{tenant.branding.location}</span>
                  </div>
                )}
              </div>
            </div>

            <div className={styles.headerActions}>
              {tenant.branding?.badge1 && <div data-site-global="booking.badge1" className={styles.badge}>{tenant.branding.badge1}</div>}
              {tenant.branding?.badge2 && <div data-site-global="booking.badge2" className={styles.badge}>{tenant.branding.badge2}</div>}
            </div>
          </div>

          <div className={styles.grid}>
            <section className={styles.panel}>
              <div className={styles.sectionHeader}>
                <div data-site-global="booking.serviceSectionImageUrl" className={styles.sectionHeaderMedia}>
                  {tenant.branding?.serviceSectionImageUrl
                    ? <img src={tenant.branding.serviceSectionImageUrl} alt="" className={styles.sectionHeaderImage} />
                    : <IconGlyph kind="service" className={styles.iconGlyph} />}
                </div>
                <h2>{theme.serviceSectionTitle || 'Choose a Service'}</h2>
              </div>

              <div className={styles.serviceList}>
                {services.map((service) => (
                  <button
                    key={service.id}
                    type="button"
                    className={`${styles.serviceCard} ${selectedService?.id === service.id ? styles.selected : ''}`}
                    onClick={() => setSelectedService(service)}
                  >
                    <div className={styles.serviceInfo}>
                      <div className={styles.serviceGlyph}>
                        {service.image_url
                          ? <img src={service.image_url} alt="" className={styles.serviceGlyphImage} />
                          : <IconGlyph kind="item" className={styles.iconGlyph} />}
                      </div>
                      <div className={styles.serviceText}>
                        <h3>{service.name}</h3>
                        {!theme.hideDuration && <span>{formatDuration(service.duration_minutes)}</span>}
                        {service.description && (
                          <p className={styles.serviceDescription}>{service.description}</p>
                        )}
                      </div>
                    </div>
                    <div className={styles.servicePrice}>{priceFormatter(service)}</div>
                  </button>
                ))}
                {services.length === 0 && <p className={styles.helperText}>{theme.emptyServicesText || 'No services are currently available.'}</p>}
              </div>

              {groupRules && quote && (
                <div className={styles.block}>
                  <label className={styles.blockLabel} htmlFor="booking-party-size">How many {groupRules.unit}?</label>
                  <div className={styles.partyPicker}>
                    <button type="button" className={styles.partyStep} onClick={() => setPartySize(partySize - 1)} disabled={partySize <= groupRules.min} aria-label={`One less ${unitSingular(groupRules.unit)}`}>−</button>
                    <input
                      id="booking-party-size"
                      type="number"
                      inputMode="numeric"
                      min={groupRules.min}
                      max={groupRules.max}
                      value={partyDraft ?? partySize}
                      onChange={(e) => {
                        setPartyDraft(e.target.value);
                        const typed = Number(e.target.value);
                        if (Number.isInteger(typed) && typed >= groupRules.min && typed <= groupRules.max) setPartySize(typed);
                      }}
                      onBlur={() => { if (partyDraft !== null) setPartySize(partyDraft); setPartyDraft(null); }}
                      className={styles.partyInput}
                    />
                    <button type="button" className={styles.partyStep} onClick={() => setPartySize(partySize + 1)} disabled={partySize >= groupRules.max} aria-label={`One more ${unitSingular(groupRules.unit)}`}>+</button>
                    <div className={styles.partyTotal} aria-live="polite">
                      <strong>{formatMoney(quote.total, serviceCurrency)}</strong>
                      <span>{quote.per === 'person' ? quote.note : `Group rate for ${quote.partySize} ${quote.partySize === 1 ? unitSingular(groupRules.unit) : groupRules.unit}`}</span>
                    </div>
                  </div>
                  {groupRules.tiers.length > 1 && (
                    <ul className={styles.partyTiers}>
                      {tierLines(selectedService).map((line) => <li key={line}>{line}</li>)}
                    </ul>
                  )}
                </div>
              )}

              {addonItems.length > 0 && (
                <div className={styles.block}>
                  <div className={styles.blockLabel}>{theme.addons?.title || 'Add-ons'}</div>
                  <div className={styles.addonGrid}>
                    {addonItems.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`${styles.addonCard} ${selectedAddons.has(item.id) ? styles.selected : ''}`}
                        onClick={() => toggleAddon(item.id)}
                      >
                        <div>
                          <strong>{item.name}</strong>
                          {item.description && <span>{item.description}</span>}
                        </div>
                        <em>{item.price === 0 ? 'Included' : formatMoney(item.price, serviceCurrency)}</em>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className={styles.block}>
                <div className={styles.blockLabel}>{theme.dateLabel || 'Choose your date'}</div>
                <div
                  className={`${styles.inputShell} ${styles.inputShellDate}`}
                  onClick={openDatePicker}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      openDatePicker();
                    }
                  }}
                  role="button"
                  tabIndex={0}
                  aria-label={theme.dateLabel || 'Choose your date'}
                >
                  <input
                    ref={dateInputRef}
                    type="date"
                    min={todayInputValue}
                    value={selectedDate}
                    onChange={(e) => {
                      setHasDateInteraction(true);
                      setSelectedDate(e.target.value);
                    }}
                  />
                  <IconGlyph kind="calendar" className={styles.inputIcon} />
                </div>
              </div>

              <div className={styles.block}>
                <div className={styles.blockLabel}>{theme.timeLabel || 'Choose a time'}</div>
                {loadingSlots ? <p className={styles.helperText}>{theme.loadingSlotsText || 'Loading available times...'}</p> : (
                  <div className={styles.timeGrid}>
                    {availability.map((slot) => (
                      <button
                        key={slot.time}
                        type="button"
                        className={`${styles.timeChip} ${selectedTime === slot.time ? styles.selected : ''}`}
                        disabled={!slot.available}
                        title={slot.message || undefined}
                        aria-label={`${slot.label || slot.time}${slot.available ? '' : ` — ${slot.message || 'Unavailable'}`}`}
                        onClick={() => { setIsAfterHoursRequest(false); setSelectedTime(slot.time); }}
                      >
                        <span>{slot.label || slot.time}</span>
                        {!slot.available && <small>{slot.message || slot.adminReason || 'Unavailable'}</small>}
                      </button>
                    ))}
                    {!availability.some(slot => slot.available) && <p className={styles.helperText}>{availabilityMessage || theme.noSlotsText || 'No slots available for this date.'}</p>}
                  </div>
                )}
                {afterHours.enabled && (
                  <div className={styles.afterHoursRequest}>
                    <div>
                      <strong>Need a time outside business hours?</strong>
                      <p>Request a custom time. The business will review it before confirming.{afterHoursFee > 0 ? ` An additional ${formatCurrency(afterHoursFee, serviceCurrency)} applies if approved.` : ''}</p>
                    </div>
                    <input
                      type="time"
                      aria-label="Requested after-hours time"
                      value={isAfterHoursRequest ? (selectedTime || '') : ''}
                      onChange={(e) => { setIsAfterHoursRequest(Boolean(e.target.value)); setSelectedTime(e.target.value || null); }}
                    />
                  </div>
                )}
              </div>

              {tenant.branding?.bookingFooterNote && (
                <div data-site-global="booking.footerNote" className={styles.bookingNote}>{tenant.branding.bookingFooterNote}</div>
              )}
            </section>

            <section className={`${styles.panel} ${styles.formPanel}`}>
              <div className={styles.sectionHeader}>
                <div className={styles.sectionHeaderMedia}>
                  <IconGlyph kind="details" className={styles.iconGlyph} />
                </div>
                <h2>{theme.detailsSectionTitle || 'Your Details'}</h2>
              </div>

              {theme.privacyNotice && (
                <div className={styles.paymentNotice}>
                  <strong>Patient privacy</strong>
                  <p>{theme.privacyNotice}</p>
                </div>
              )}
              <form onSubmit={handleBooking}>
                <div className={styles.field}>
                  <label>Full name</label>
                  <div className={styles.inputShell}>
                    <input type="text" required placeholder={theme.namePlaceholder || 'e.g., Jordan Smith'} value={name} onChange={(e) => setName(e.target.value)} />
                  </div>
                </div>

                <div className={styles.field}>
                  <label>Email address</label>
                  <div className={styles.inputShell}>
                    <input type="email" required placeholder={theme.emailPlaceholder || 'hello@example.com'} value={email} onChange={(e) => setEmail(e.target.value)} />
                  </div>
                </div>

                <div className={styles.field}>
                  <label>Phone number</label>
                  <div className={styles.inputShell}>
                    <input type="tel" required placeholder={theme.phonePlaceholder || '+1 (555) 000-9999'} value={phone} onChange={(e) => { setPhone(e.target.value); setWhatsappOptIn(false); }} />
                  </div>
                </div>

                {optionConfig && optionConfig.options.length > 0 && (
                  <div className={styles.field}>
                    <label>{optionConfig.label}</label>
                    <div className={styles.inputShell}>
                      <select value={selectedOption?.value || ''} onChange={(e) => setSelectedOption(optionConfig.options.find((option) => option.value === e.target.value) || null)}>
                        {optionConfig.options.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                )}

                {resolvedFields.map((field) => (
                  <div className={styles.field} key={field.name}>
                    <label>{field.label}</label>
                    <div className={`${styles.inputShell} ${field.type === 'textarea' ? styles.textareaShell : ''}`}>
                      <FieldControl field={field} value={extraState[field.name] || ''} onChange={handleExtraFieldChange} />
                    </div>
                    {field.helperText && <p className={styles.helperText}>{field.helperText}</p>}
                  </div>
                ))}

                {intakeForm && <BookingIntake key={intakeKey} form={intakeForm} answers={intakeAnswers} update={updateIntake} />}

                {paymentDetails.offered.length > 1 && (
                  <fieldset className={styles.methodChooser}>
                    <legend>How would you like to pay?</legend>
                    <div className={styles.methodOptions}>
                      {paymentDetails.offered.map((key) => {
                        const option = tenant.payment_gateways?.[key];
                        return (
                          <label key={key} className={`${styles.methodOption} ${paymentDetails.mode === key ? styles.methodOptionActive : ''}`}>
                            <input
                              type="radio"
                              name="payment_method"
                              value={key}
                              checked={paymentDetails.mode === key}
                              onChange={() => { setPaymentChoice(key); setReceiptImage(null); }}
                            />
                            <span className={styles.methodIcon} aria-hidden="true">{option?.icon || (option?.kind === 'link' || key === 'paypal' ? '💳' : '🧾')}</span>
                            <span className={styles.methodText}>
                              <strong>{methodLabel(tenant, key)}</strong>
                              {option?.kind === 'offline'
                                ? <small>Cash or card when you arrive</small>
                                : option?.currency && <small>{option.currency === 'USD' ? 'Pay in US$' : 'Pay in J$'}</small>}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                )}

                {paymentDetails.calloutTitle && (
                  <div className={`${styles.paymentNotice} ${paymentDetails.hasConfigurationIssue ? styles.paymentNoticeError : ''}`}>
                    <strong>{paymentDetails.calloutTitle}</strong>
                    <p>{paymentDetails.calloutCopy}</p>
                    {paymentDetails.payLink && (
                      <a className={styles.walletPayButton} href={paymentDetails.payLink} target="_blank" rel="noreferrer">
                        Open {paymentDetails.gatewayLabel} to pay
                      </a>
                    )}
                  </div>
                )}

                {needsReceipt && (
                  <div className={styles.field}>
                    <label>{paymentDetails.mode === 'manual' ? (theme.receiptLabel || 'Bank transfer receipt') : paymentDetails.mode === 'remittance' ? 'Money transfer receipt' : `${paymentDetails.gatewayLabel} payment screenshot`}</label>
                    <div className={styles.inputShell}>
                      <input key={paymentDetails.mode} type="file" accept="image/*" required onChange={(e) => setReceiptImage(e.target.files[0])} />
                    </div>
                    <p className={styles.helperText}>
                      {paymentDetails.mode === 'manual'
                        ? (tenant.bank_transfer_instructions || 'Please attach your transfer screenshot before booking.')
                        : paymentDetails.mode === 'remittance'
                          ? 'Attach a photo of the receipt showing the tracking number (MTCN).'
                          : `Attach the ${paymentDetails.gatewayLabel} confirmation screenshot showing the amount and recipient.`}
                      {theme.receiptHelperText && <> {theme.receiptHelperText}</>}
                    </p>
                  </div>
                )}

                <div className={styles.summary}>
                  <div className={styles.summaryRow}>
                    <span>{theme.summaryServiceLabel || 'Service'}</span>
                    <strong>{selectedService ? selectedService.name : '—'}</strong>
                  </div>
                  {quote?.note && (
                    <div className={styles.summaryRow}>
                      <span>{groupRules.unit.charAt(0).toUpperCase() + groupRules.unit.slice(1)}</span>
                      <strong>{quote.note}</strong>
                    </div>
                  )}
                  <div className={styles.summaryRow}>
                    <span>{theme.summaryDateLabel || 'Date & time'}</span>
                    <strong>{formatDisplayDate(selectedDate)} at {formatDisplayTime(selectedTime)}</strong>
                  </div>
                  {summaryRows.map((row) => (
                    <div className={styles.summaryRow} key={row.label}>
                      <span>{row.label}</span>
                      <strong>{row.value}</strong>
                    </div>
                  ))}
                  {isAfterHoursRequest && (
                    <div className={styles.summaryRow}>
                      <span>After-hours request fee</span>
                      <strong>{formatCurrency(afterHoursFee, serviceCurrency)}</strong>
                    </div>
                  )}
                  {paymentDetails.collectNow && (
                    <div className={styles.summaryRow}>
                      <span>{paymentDetails.summaryLabel}</span>
                      <strong>{formatCurrency(paymentDetails.dueToday, serviceCurrency)}</strong>
                    </div>
                  )}
                  {paymentDetails.collectNow && paymentDetails.requirement === 'deposit' && paymentDetails.balanceLater > 0 && (
                    <div className={styles.summaryRow}>
                      <span>Remaining later</span>
                      <strong>{formatCurrency(paymentDetails.balanceLater, serviceCurrency)}</strong>
                    </div>
                  )}
                  <div className={`${styles.summaryRow} ${styles.totalRow}`}>
                    <span>{theme.totalLabel || 'Total'}</span>
                    <strong>{theme.totalFormatter ? theme.totalFormatter(totalAmount, pricedService) : formatMoney(totalAmount, serviceCurrency)}</strong>
                  </div>
                </div>

                <label className={styles.termsConsent}>
                  <input
                    type="checkbox"
                    required
                    checked={termsAccepted}
                    onChange={(e) => setTermsAccepted(e.target.checked)}
                  />
                  <span>
                    I agree to the <a href="/terms" target="_blank" rel="noreferrer">ICSS Bookings Terms &amp; Conditions</a> and{' '}
                    <a href="/terms#privacy" target="_blank" rel="noreferrer">Privacy Policy</a>
                    {tenant.bookingPolicy ? (
                      <>
                        {', and '}{tenant.name}{'’s '}
                        <button
                          type="button"
                          className={styles.termsLink}
                          onClick={() => setNoticeModal({ title: `${tenant.name} booking policy`, message: tenant.bookingPolicy })}
                        >
                          booking &amp; cancellation policy
                        </button>
                      </>
                    ) : null}
                    .
                  </span>
                </label>

                {tenant.whatsapp_available === true && tenant.whatsapp_terms_version && !isDemo && (
                  <label className={styles.termsConsent}>
                    <input type="checkbox" checked={whatsappOptIn} onChange={(e) => setWhatsappOptIn(e.target.checked)} />
                    <span>
                      <strong>Send me booking updates on WhatsApp (optional)</strong><br />
                      I accept the <a href="/whatsapp-terms" target="_blank" rel="noreferrer">WhatsApp Messaging Terms</a> and agree to receive confirmations, reminders and changes from ICSS Bookings at the number above. Reply STOP at any time.
                    </span>
                  </label>
                )}
                <button type="submit" className={styles.primaryButton} disabled={submitting || !selectedService || paymentDetails.hasConfigurationIssue || !termsAccepted}>
                  {submitting ? 'Submitting appointment…' : isAfterHoursRequest ? 'Submit time request' : (theme.bookButtonLabel || paymentDetails.buttonLabel)}
                </button>
                <div className={styles.footerNote}>
                  {theme.footerNote || 'Secure booking. Cancellation policy applies.'}
                </div>
              </form>
            </section>
          </div>
        </div>
      </div>

      {noticeModal && (
        <div className={styles.modalOverlay} style={themeVars}>
          <div className={`${styles.modalCard} ${styles.noticeCard}`}>
            <div className={styles.modalIcon}><IconGlyph kind="calendar" className={styles.iconGlyph} /></div>
            <h2>{noticeModal.title}</h2>
            <p className={styles.modalLead} style={{ whiteSpace: 'pre-line' }}>{noticeModal.message}</p>
            <button type="button" onClick={() => setNoticeModal(null)} className={styles.primaryButton}>
              OK
            </button>
          </div>
        </div>
      )}

      {confirmModal && (
        <div className={styles.modalOverlay} style={themeVars}>
          <div className={styles.modalCard}>
            <div className={styles.modalIcon}><IconGlyph kind="check" className={styles.iconGlyph} /></div>
            <h2>{confirmModal.title}</h2>
            <p className={styles.modalLead}>
              {confirmModal.text}
            </p>
            {confirmModal.whatsappStatus === 'pending' && (
              <p className={styles.modalTime}>WhatsApp updates requested for this booking.</p>
            )}
            {confirmModal.whatsappStatus === 'unavailable' && (
              <p className={styles.modalTime}>WhatsApp updates are unavailable for this booking. Check your email for updates.</p>
            )}
            <div className={styles.modalSummary}>
              <p className={styles.modalLabel}>{confirmModal.status === 'pending_quote_confirmation' ? 'Preferred visit' : 'Your appointment'}</p>
              <p className={styles.modalService}>{confirmModal.service}</p>
              <p className={styles.modalTime}>
                {formatLongDisplayDate(confirmModal.date)}
                {' at '}
                {formatDisplayTime(confirmModal.time)}
              </p>
              {confirmModal.checkoutUrl && !confirmModal.gatewayLabel && (
                <div className={styles.conversionSummary}>
                  <span>{confirmModal.sourceAmount}</span>
                  <span aria-hidden="true">→</span>
                  <strong>{confirmModal.paypalAmount}</strong>
                  {confirmModal.rate && <small>Conversion rate: JMD ${Number(confirmModal.rate).toFixed(2)} = USD $1.00</small>}
                </div>
              )}
              {confirmModal.checkoutUrl && confirmModal.gatewayLabel && (
                <p className={styles.modalTime}>Amount: <strong>{confirmModal.paypalAmount}</strong> · Reference: <strong>{confirmModal.reference}</strong></p>
              )}
            </div>
            {confirmModal.checkoutUrl && (
              <a href={confirmModal.checkoutUrl} target="_blank" rel="noreferrer" className={styles.paypalButton}>
                Open {confirmModal.gatewayLabel || 'PayPal'} and Pay {confirmModal.paypalAmount}
              </a>
            )}
            {confirmModal.status === 'confirmed' && (
              <>
                <p className={styles.modalToolsLabel}>Add to your calendar</p>
                <div className={styles.modalActions}>
                  <button
                    type="button"
                    onClick={() => generateICS(confirmModal.service, confirmModal.date, confirmModal.time, confirmModal.duration, tenant.name, tenant.branding?.location)}
                    className={styles.secondaryButton}
                  >
                    Apple / Outlook
                  </button>
                  <a
                    href={googleCalUrl(confirmModal.service, confirmModal.date, confirmModal.time, confirmModal.duration, tenant.name, tenant.branding?.location)}
                    target="_blank"
                    rel="noreferrer"
                    className={styles.secondaryButton}
                  >
                    Google Calendar
                  </a>
                </div>
              </>
            )}
            <button type="button" onClick={() => { setConfirmModal(null); window.location.reload(); }} className={confirmModal.checkoutUrl ? styles.secondaryButton : styles.primaryButton}>
              {confirmModal.checkoutUrl ? 'Return to booking site' : 'Done'}
            </button>
          </div>
        </div>
      )}
    </>
  );
}
