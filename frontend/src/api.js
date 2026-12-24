// src/api.js — Centralized API client for all backend requests
const BASE = '/api/v1';

// apiFetch — uses owner token from localStorage by default.
// Pass overrideToken to use an impersonation overlay token instead.
async function apiFetch(path, options = {}, overrideToken = null) {
  const token = overrideToken || localStorage.getItem('icss_token');
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw Object.assign(new Error(err.error || 'Request failed'), { status: res.status, data: err });
  }
  return res.json();
}

async function apiBlob(path) {
  const token = localStorage.getItem('icss_token');
  const res = await fetch(`${BASE}${path}`, { headers: token ? { Authorization:`Bearer ${token}` } : {} });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error:res.statusText }));
    throw new Error(err.error || 'Download failed');
  }
  return res.blob();
}

export const api = {
  // Auth
  login:  (body) => apiFetch('/auth/login', { method: 'POST', body }),
  me:     ()     => apiFetch('/auth/me'),
  forgotPassword: (email, tenantSlug) => apiFetch('/auth/forgot-password', { method: 'POST', body: { email, tenantSlug } }),
  resetPassword: (email, token, newPassword) => apiFetch('/auth/reset-password', { method: 'POST', body: { email, token, newPassword } }),

  // Themes
  themes: () => apiFetch('/themes'),

  // Public endpoints
  publicTenant:   (slug) => apiFetch('/public/tenant',   { headers: { 'X-Tenant-Slug': slug } }),
  publicServices: (slug) => apiFetch('/public/services', { headers: { 'X-Tenant-Slug': slug } }),

  // Public Booking Flow
  publicAvailability: (slug, date, serviceId) =>
    apiFetch(`/availability?date=${date}${serviceId ? `&service_id=${serviceId}` : ''}`, {
      cache: 'no-store',
      headers: { 'X-Tenant-Slug': slug },
    }),
  publicCreateBooking: (slug, body) =>
    apiFetch('/bookings', { method: 'POST', body, headers: { 'X-Tenant-Slug': slug } }),
  publicVerifyPayment: (slug, bookingId, transactionId) =>
    apiFetch(`/bookings/${bookingId}/verify-payment`, {
      method: 'POST',
      body: { transaction_id: transactionId },
      headers: { 'X-Tenant-Slug': slug },
    }),

  // Onboarding – create pending signup + PayPal subscription
  createPendingSignup: (body) => apiFetch('/payments/paypal/create-subscription', { method: 'POST', body }),
  approvePayPalSubscription: (body) => apiFetch('/payments/paypal/approve', { method: 'POST', body }),
  privateInvite: (token) => apiFetch(`/payments/private-invite/${encodeURIComponent(token)}`),
  privateSignup: (body) => apiFetch('/payments/private-signup', { method: 'POST', body }),

  // Editor – layout CRUD
  getLayout:  (slug)         => apiFetch(`/tenants/${slug}/layout`),
  saveLayout: (slug, layout) => apiFetch(`/tenants/${slug}/layout`, { method: 'PATCH', body: layout }),

  // Payment Settings
  savePaymentSettings: (slug, settings) => apiFetch(`/tenants/${slug}/payment-settings`, { method: 'PATCH', body: settings }),

  // Services
  getServices:   ()           => apiFetch('/services'),
  createService: (service)    => apiFetch('/services', { method: 'POST', body: service }),
  updateService: (id, service)=> apiFetch(`/services/${id}`, { method: 'PATCH', body: service }),

  // Admin Bookings
  summary:  ()           => apiFetch('/admin/summary'),
  bookings: (params = '') => apiFetch(`/bookings?${params}`),
  updateBookingStatus: (id, status, note) => apiFetch(`/bookings/${id}/status`, { method: 'PATCH', body: { status, note } }),

  consultations: {
    calendar: signal => apiFetch('/consultations', { signal, cache: 'no-store' }),
    slots: (host, date, signal) => apiFetch(`/consultations/slots?${new URLSearchParams({ host, date })}`, { signal, cache: 'no-store' }),
    book: body => apiFetch('/consultations', { method: 'POST', body }),
    manage: (body, signal) => apiFetch('/consultations/manage', { method: 'POST', body, signal })
  },

  // ── Platform Console (platform_owner only) ────────────────────────────────
  // All platform calls use the owner's main localStorage token automatically.
  platform: {
    listAnnouncements: () => apiFetch('/platform/announcements', { cache: 'no-store' }),
    publishAnnouncement: body => apiFetch('/platform/announcements', { method: 'POST', body }),
    withdrawAnnouncement: id => apiFetch(`/platform/announcements/${encodeURIComponent(id)}/withdraw`, { method: 'POST' }),
    consultationList: (filters, signal) => apiFetch(`/platform/consultations?${new URLSearchParams(filters)}`, { signal, cache: 'no-store' }),
    consultationGet: (id, signal) => apiFetch(`/platform/consultations/${encodeURIComponent(id)}`, { signal, cache: 'no-store' }),
    consultationSchedule: (id, body) => apiFetch(`/platform/consultations/hosts/${id}`, { method: 'PUT', body }),
    consultationFollowUpPreview: (id, body) => apiFetch(`/platform/consultations/${encodeURIComponent(id)}/follow-up-preview`, { method: 'POST', body }),
    consultationChange: (id, body) => apiFetch(`/platform/consultations/${id}`, { method: 'PATCH', body }),
    consultationSlots: (host, date, signal, exclude) => apiFetch(`/platform/consultations/slots?${new URLSearchParams({ host, date, ...(exclude ? { exclude } : {}) })}`, { signal, cache: 'no-store' }),

    // Tenant management
    listTenants:          (search = '', page = 1) => apiFetch(`/platform/tenants?search=${encodeURIComponent(search)}&page=${page}`),
    getTenant:            (id)   => apiFetch(`/platform/tenants/${id}`),
    getTenantHealth:      (id)   => apiFetch(`/platform/tenants/${id}/health`),
    getTenantServices:    (id)   => apiFetch(`/platform/tenants/${id}/services`),
    getTenantBookings:    (id)   => apiFetch(`/platform/tenants/${id}/bookings`),
    getTenantPayments:    (id)   => apiFetch(`/platform/tenants/${id}/payment-settings`),
    getTenantProvisioning:(id)   => apiFetch(`/platform/tenants/${id}/provisioning`),
    resetTenantPassword:  (id)   => apiFetch(`/platform/tenants/${id}/reset-password`, { method: 'POST' }),
    resetTenantDashboardTour: (id) => apiFetch(`/platform/tenants/${id}/reset-dashboard-tour`, { method: 'POST' }),
    updateTenantStatus:   (id, active) => apiFetch(`/platform/tenants/${id}/status`, { method: 'PATCH', body: { active } }),
    deleteTenant:         (id)   => apiFetch(`/platform/tenants/${id}`, { method: 'DELETE' }),

    // Themes
    getThemes:            ()         => apiFetch('/platform/themes'),
    getThemeTenants:      (themeId)  => apiFetch(`/platform/themes/${themeId}/tenants`),

    // Diagnostics
    getJobs:              ()          => apiFetch('/platform/jobs'),
    updateJobStatus:      (id,status,note) => apiFetch(`/platform/jobs/${id}/status`, { method:'PATCH', body:{status,note} }),
    getDashboardAnalytics:()          => apiFetch('/platform/dashboard-analytics'),
    getAuditLog:          (tenantId)  => apiFetch(`/platform/audit-log${tenantId ? `?tenantId=${tenantId}` : ''}`),
    getPayments:          (tenantId)  => apiFetch(`/platform/payments${tenantId ? `?tenantId=${tenantId}` : ''}`),
    getBuildInfo:         ()          => apiFetch('/platform/build-info'),
    getEnvCheck:          ()          => apiFetch('/platform/env-check'),

    // Impersonation — returns { session_id, token, expires_at, mode, tenant }
    // The returned token is the OVERLAY token — kept in React state only (never localStorage)
    startImpersonation:   (tenantId, mode, reason) =>
      apiFetch(`/platform/impersonate/tenant/${tenantId}`, { method: 'POST', body: { mode, reason } }),
    endImpersonation:     (sessionId) =>
      apiFetch(`/platform/impersonation/${sessionId}/end`, { method: 'POST' }),
    elevateImpersonation: (sessionId, reason) =>
      apiFetch(`/platform/impersonation/${sessionId}/elevate`, { method: 'POST', body: { reason } }),
    getActiveSessions:    () => apiFetch('/platform/impersonation/active'),
    getDeveloperAdmins:   () => apiFetch('/platform/developer-admins'),
    createDeveloperAdmin: (body) => apiFetch('/platform/developer-admins', { method: 'POST', body }),
    getAgreements:        () => apiFetch('/partners'),
    ownerSignAgreement:   (id,body) => apiFetch(`/partners/${id}/owner-sign`, { method:'POST', body }),
    revokeAgreementInvite:(id) => apiFetch(`/partners/${id}`, { method:'DELETE' }),
    getAgreementPdf:      (id) => apiBlob(`/partners/${id}/download`),
    getAgreementTemplate: () => apiBlob('/partners/template/download'),

    // Safe write actions
    expireHold:           (bookingId) =>
      apiFetch(`/platform/bookings/${bookingId}/expire-hold`, { method: 'POST' }),
    replayProvisioning:   (tenantId)  =>
      apiFetch(`/platform/tenants/${tenantId}/replay-provisioning`, { method: 'POST' }),
  },
};
