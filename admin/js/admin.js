/**
 * ICSS Admin Dashboard — Shared JavaScript
 * Handles: auth, API calls, UI utilities
 */

// ── Config ────────────────────────────────────────────────────────────────────
// Walkthroughs are available only through an explicit action in Settings.
const ADMIN_TUTORIAL_ENABLED = true;
const API_BASE = '';  // Same-origin; update if API is on a separate domain

// ── Impersonation Token Persistence ──────────────────────────────────────────
// When the platform console opens an admin page with ?_impToken=xxx&tenant=xxx,
// save both to sessionStorage so they survive page-to-page navigation.
(function bootstrapImpersonation() {
    const params = new URLSearchParams(window.location.search);
    const tok = params.get('_impToken');
    const ten = params.get('tenant');
    if (tok) sessionStorage.setItem('_impToken', tok);
    if (ten) sessionStorage.setItem('_impTenant', ten);
})();

// ── Admin Theme (paint-time bootstrap) ───────────────────────────────────────
// Apply the last-known theme from localStorage *synchronously*, before the rest
// of the page renders, so returning testing-account visitors don't see a flash
// of the default 'light' theme. initAdminThemeSwitcher() (below) later confirms
// this against the backend and is the only place allowed to change it.
(function bootstrapAdminTheme() {
    try {
        const cached = localStorage.getItem('icss_admin_theme');
        if (cached) document.documentElement.setAttribute('data-admin-theme', cached);
    } catch (error) { /* localStorage unavailable — fall back to the default theme */ }
})();

// ── Auth Helpers ──────────────────────────────────────────────────────────────
function getImpToken()  { return new URLSearchParams(window.location.search).get('_impToken') || sessionStorage.getItem('_impToken'); }
function getImpTenant() { return new URLSearchParams(window.location.search).get('tenant')    || sessionStorage.getItem('_impTenant'); }

function getToken() {
    const imp = getImpToken();
    if (imp) return imp;
    return localStorage.getItem('icss_token');
}

function getUser() {
    const imp = getImpToken();
    if (imp) {
        try {
            const payload = JSON.parse(atob(imp.split('.')[1]));
            return {
                id: payload.id,
                actor_user_id: payload.actor_user_id,
                email: payload.email,
                role: payload.role,
                tenant_id: payload.tenant_id,
                tenant_slug: payload.tenant_slug || getImpTenant(),
                name: payload.tenant_name ? `Impersonating: ${payload.tenant_name}` : (payload.name || payload.email || 'Tenant Admin').split('@')[0]
            };
        } catch (e) {
            console.error('Failed to parse impersonation token', e);
        }
    }

    const raw = localStorage.getItem('icss_user');
    try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

function setAuth(token, user) {
    localStorage.setItem('icss_token', token);
    localStorage.setItem('icss_user', JSON.stringify(user));
}

function clearAuth() {
    // Storage can be unavailable in strict/private browser modes. A failed
    // cleanup must never prevent the user from reaching the login screen.
    try {
        localStorage.removeItem('icss_token');
        localStorage.removeItem('icss_user');
    } catch (error) {
        console.warn('Unable to clear persistent authentication storage', error);
    }
    try {
        sessionStorage.removeItem('_impToken');
        sessionStorage.removeItem('_impTenant');
    } catch (error) {
        console.warn('Unable to clear impersonation storage', error);
    }
}

function canOpenPatients() {
    return !getImpToken() && getUser()?.role === 'tenant_admin';
}

function requireAuth() {
    const token = getToken();
    if (!token) {
        window.location.href = 'login.html';
        return false;
    }
    const user = getUser();
    if (user?.role === 'platform_partner' && !window.location.pathname.endsWith('/contracts.html') && !window.location.pathname.endsWith('contracts.html')) {
        window.location.href = 'contracts.html';
        return false;
    }
    return true;
}

function logout(event) {
    event?.preventDefault?.();
    clearAuth();
    window.location.replace('login.html');
}

function populateUserUI() {
    const user = getUser();
    if (!user) return;
    const nameEl   = document.getElementById('userName');
    const roleEl   = document.getElementById('userRole');
    const avatarEl = document.getElementById('userAvatar');
    if (nameEl)   nameEl.textContent   = user.name || user.email;
    if (roleEl)   roleEl.textContent   = capitalize(user.role || 'user');
    if (avatarEl) avatarEl.textContent = (user.name || user.email || 'U')[0].toUpperCase();

    // Show super-admin elements
    if (user.role === 'super_admin' || user.role === 'platform_owner') {
        document.querySelectorAll('.super-admin-only').forEach(el => el.classList.remove('hidden'));
    }
}

// ── API Fetch ──────────────────────────────────────────────────────────────────
function getTenantSlug() {
    // Priority: URL param → sessionStorage impersonation → user object
    const params = new URLSearchParams(window.location.search);
    if (params.has('tenant')) return params.get('tenant');
    const imp = sessionStorage.getItem('_impTenant');
    if (imp) return imp;
    const user = getUser();
    return user ? user.tenant_slug : null;
}

async function apiFetch(path, options = {}) {
    const token = getToken();
    const tenantSlug = getTenantSlug();
    const headers = {
        'Content-Type': 'application/json',
        ...(token ? { 'Authorization': `Bearer ${token}` } : {}),
        ...(tenantSlug ? { 'X-Tenant-Slug': tenantSlug } : {}),
        ...options.headers
    };

    // Serialize body to JSON string if it's a plain object
    let body = options.body;
    if (body !== undefined && body !== null && typeof body === 'object' && !(body instanceof FormData) && !(body instanceof URLSearchParams)) {
        body = JSON.stringify(body);
    }

    const res = await fetch(API_BASE + path, { ...options, headers, body });

    // A 401 means an expired session only when one was sent. Without a token (the sign-in
    // form) it is a wrong email or password, and the page must show that message.
    if (res.status === 401 && token) {
        clearAuth();
        window.location.href = 'login.html';
        throw new Error('Session expired. Please log in again.');
    }

    const data = await res.json();
    if (!res.ok) {
        const error = new Error(data.error || `HTTP ${res.status}`);
        error.status = res.status;
        if (data && typeof data === 'object') Object.assign(error, data);
        throw error;
    }
    return data;
}

// ── UI Utilities ──────────────────────────────────────────────────────────────
function capitalize(str) {
    if (!str) return '';
    return str.charAt(0).toUpperCase() + str.slice(1);
}

function extractDateParts(dateValue) {
    if (!dateValue) return null;

    if (dateValue instanceof Date && !Number.isNaN(dateValue.getTime())) {
        return {
            year: dateValue.getUTCFullYear(),
            month: dateValue.getUTCMonth() + 1,
            day: dateValue.getUTCDate()
        };
    }

    const match = String(dateValue).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!match) return null;

    return {
        year: Number(match[1]),
        month: Number(match[2]),
        day: Number(match[3])
    };
}

function formatDate(dateStr) {
    if (!dateStr) return '—';
    try {
        const parts = extractDateParts(dateStr);
        if (!parts) return dateStr;
        const d = new Date(parts.year, parts.month - 1, parts.day, 12, 0, 0);
        return d.toLocaleDateString('en-US', { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
    } catch { return dateStr; }
}

function formatTime(timeStr) {
    if (!timeStr) return '—';
    try {
        const t = typeof timeStr === 'string' ? timeStr.slice(0, 5) : timeStr;
        const [h, m] = t.split(':');
        const hour   = parseInt(h, 10);
        const ampm   = hour >= 12 ? 'PM' : 'AM';
        const h12    = hour > 12 ? hour - 12 : (hour === 0 ? 12 : hour);
        return `${h12}:${String(m).padStart(2, '0')} ${ampm}`;
    } catch { return timeStr; }
}

function showToast(message, type = 'success') {
    const existing = document.getElementById('icssToast');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.id          = 'icssToast';
    toast.className   = `toast toast-${type}`;
    toast.textContent = message;
    document.body.appendChild(toast);

    requestAnimationFrame(() => toast.classList.add('toast-show'));
    setTimeout(() => {
        toast.classList.remove('toast-show');
        setTimeout(() => toast.remove(), 400);
    }, 3500);
}

function statusBadge(status) {
    const map = {
        confirmed:   { label: 'Confirmed',   cls: 'badge-confirmed' },
        cancelled:   { label: 'Cancelled',   cls: 'badge-cancelled' },
        completed:   { label: 'Completed',   cls: 'badge-completed' },
        no_show:     { label: 'No Show',     cls: 'badge-noshow'    },
        new:         { label: 'New',         cls: 'badge-new'       },
        reviewed:    { label: 'Reviewed',    cls: 'badge-reviewed'  },
        in_progress: { label: 'In Progress', cls: 'badge-progress'  },
        paid:        { label: 'Paid',        cls: 'badge-confirmed' },
        pending:     { label: 'Pending',     cls: 'badge-pending'   },
        pending_payment: { label: 'Awaiting Payment', cls: 'badge-awaiting' },
        pending_manual_confirmation: { label: 'Payment Review', cls: 'badge-awaiting' },
        pending_quote_confirmation: { label: 'Quote Requested', cls: 'badge-reviewed' },
        pending_after_hours_confirmation: { label: 'After-hours Request', cls: 'badge-reviewed' },
        rejected:    { label: 'Rejected',    cls: 'badge-cancelled' },
        expired:     { label: 'Expired',     cls: 'badge-cancelled' }
    };
    const info = map[status] || { label: capitalize(status), cls: 'badge-default' };
    return `<span class="badge ${info.cls}">${info.label}</span>`;
}

function confirmDialog(message) {
    return window.confirm(message);
}

// ── Help & Support ───────────────────────────────────────────────────────────
const SUPPORT_META_FALLBACK = {
    supportEmail: 'icssbookingsystem@gmail.com',
    supportLabel: 'ICSS Developer Support'
};

let supportMetaCache = { ...SUPPORT_META_FALLBACK };
let supportMetaPromise = null;

function escapeHtml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getAdminDashboardHref() {
    const tenantSlug = getTenantSlug();
    const params = new URLSearchParams(window.location.search);
    const impToken = params.get('_impToken') || sessionStorage.getItem('_impToken');
    const search = new URLSearchParams();
    if (tenantSlug) search.set('tenant', tenantSlug);
    if (impToken) search.set('_impToken', impToken);
    search.set('tour', '1');
    return `index.html?${search.toString()}`;
}

function getSafeCurrentPageUrl() {
    const url = new URL(window.location.href);
    url.searchParams.delete('_impToken');
    return url.toString();
}

async function getSupportMeta() {
    if (supportMetaPromise) return supportMetaPromise;

    supportMetaPromise = apiFetch('/api/v1/admin/support-meta')
        .then((data) => {
            supportMetaCache = {
                supportEmail: data.supportEmail || SUPPORT_META_FALLBACK.supportEmail,
                supportLabel: data.supportLabel || SUPPORT_META_FALLBACK.supportLabel
            };
            syncSupportMetaUI();
            return supportMetaCache;
        })
        .catch(() => {
            supportMetaCache = { ...SUPPORT_META_FALLBACK };
            syncSupportMetaUI();
            return supportMetaCache;
        });

    return supportMetaPromise;
}

function syncSupportMetaUI() {
    const emailLabel = document.getElementById('supportDeveloperEmail');
    const emailLink = document.getElementById('supportEmailLink');
    const supportEmail = supportMetaCache.supportEmail || SUPPORT_META_FALLBACK.supportEmail;
    const supportLabel = supportMetaCache.supportLabel || SUPPORT_META_FALLBACK.supportLabel;

    if (emailLabel) {
        emailLabel.textContent = `${supportLabel}: ${supportEmail}`;
    }

    if (emailLink) {
        emailLink.href = buildSupportMailto(supportEmail);
    }
}

function buildSupportMailto(email) {
    const user = getUser();
    const subject = 'ICSS Dashboard Help Request';
    const bodyLines = [
        `Tenant: ${getTenantSlug() || 'Unknown'}`,
        `User: ${user?.name || user?.email || 'Unknown'}`,
        `Page: ${getSafeCurrentPageUrl()}`,
        '',
        'Please describe the issue here:'
    ];
    return `mailto:${encodeURIComponent(email || SUPPORT_META_FALLBACK.supportEmail)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyLines.join('\n'))}`;
}

function ensureSupportModal() {
    if (document.getElementById('supportModal')) return;

    const overlay = document.createElement('div');
    overlay.id = 'supportModal';
    overlay.className = 'modal-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `
        <div class="modal support-modal" role="dialog" aria-modal="true" aria-labelledby="supportModalTitle">
            <div class="modal-header">
                <div>
                    <p class="support-kicker">Help & Support</p>
                    <h2 class="modal-title" id="supportModalTitle">Need help with your dashboard?</h2>
                </div>
                <button class="modal-close" type="button" aria-label="Close help dialog" id="supportModalClose">&times;</button>
            </div>

            <div class="support-callout">
                <p class="support-callout__title">Reach the developer team for help with your dashboard.</p>
                <p class="support-callout__copy">Use this space to send a real support request, explain a bug, or ask for help with anything in your booking system.</p>
                <div class="support-callout__actions">

                    <a class="btn btn-secondary" id="supportEmailLink" href="${buildSupportMailto(SUPPORT_META_FALLBACK.supportEmail)}">✉ Email Developer</a>
                </div>
            </div>

            <div class="support-contact" id="supportDeveloperEmail">ICSS Developer Support: ${SUPPORT_META_FALLBACK.supportEmail}</div>

            <form id="supportRequestForm" class="support-form">
                <div class="support-form__grid">
                    <div class="form-group">
                        <label for="supportCategory">Category</label>
                        <select id="supportCategory" required>
                            <option value="general">General Help</option>
                            <option value="bug">Bug / Something Broken</option>
                            <option value="billing">Billing / Account</option>
                            <option value="feature">Feature Request</option>
                        </select>
                    </div>
                    <div class="form-group">
                        <label for="supportSubject">Subject</label>
                        <input id="supportSubject" type="text" maxlength="120" placeholder="Briefly describe what you need help with" required>
                    </div>
                </div>

                <div class="form-group">
                    <label for="supportReplyTo">Signed-in account</label>
                    <input id="supportReplyTo" type="text" readonly>
                </div>

                <div class="form-group">
                    <label for="supportMessage">Message</label>
                    <textarea id="supportMessage" rows="5" maxlength="4000" placeholder="Tell the developer what happened, what page you were on, and what you expected to happen." required></textarea>
                </div>

                <p class="support-note">The current page and tenant handle are automatically included with your message.</p>

                <div class="modal-footer">
                    <button class="btn btn-secondary" type="button" id="supportCancelBtn">Close</button>
                    <button class="btn btn-primary" type="submit" id="supportSubmitBtn">Send to Developer</button>
                </div>
            </form>
        </div>
    `;

    document.body.appendChild(overlay);

    overlay.addEventListener('click', (event) => {
        if (event.target === overlay) closeSupportModal();
    });

    document.getElementById('supportModalClose')?.addEventListener('click', closeSupportModal);
    document.getElementById('supportCancelBtn')?.addEventListener('click', closeSupportModal);
    document.getElementById('supportRestartTourBtn')?.addEventListener('click', restartDashboardTutorial);
    document.getElementById('supportRequestForm')?.addEventListener('submit', submitSupportRequest);

    syncSupportMetaUI();
}

function ensureHelpMenuEntry() {
    const nav = document.querySelector('.sidebar-nav');
    if (!nav || !getToken() || document.getElementById('helpNavBtn')) return;

    const helpButton = document.createElement('button');
    helpButton.type = 'button';
    helpButton.id = 'helpNavBtn';
    helpButton.className = 'nav-item';
    helpButton.innerHTML = '<span class="nav-icon">🛟</span> Help';
    helpButton.addEventListener('click', openSupportModal);
    nav.appendChild(helpButton);
}

function openSupportModal() {
    if (!getToken()) return;
    ensureSupportModal();

    const modal = document.getElementById('supportModal');
    const replyField = document.getElementById('supportReplyTo');
    const subjectField = document.getElementById('supportSubject');
    const user = getUser();

    if (replyField) {
        replyField.value = user?.email || 'Signed in account';
    }

    if (subjectField && !subjectField.value.trim()) {
        subjectField.value = `Help with ${document.title.replace(/^ICSS Admin\s*—\s*/i, '') || 'my dashboard'}`;
    }

    if (modal) {
        modal.classList.add('open');
        modal.setAttribute('aria-hidden', 'false');
    }

    getSupportMeta();
    if (window.innerWidth <= 900) {
        closeSidebar();
    }

    document.getElementById('supportMessage')?.focus({ preventScroll: false });
}

function closeSupportModal() {
    const modal = document.getElementById('supportModal');
    if (!modal) return;
    modal.classList.remove('open');
    modal.setAttribute('aria-hidden', 'true');
}

function restartDashboardTutorial() { requestAdminTutorial('dashboard'); }

async function submitSupportRequest(event) {
    event.preventDefault();

    const submitBtn = document.getElementById('supportSubmitBtn');
    const category = document.getElementById('supportCategory')?.value || 'general';
    const subject = document.getElementById('supportSubject')?.value.trim() || '';
    const message = document.getElementById('supportMessage')?.value.trim() || '';

    if (!subject) {
        showToast('Please add a short subject for your support request.', 'error');
        return;
    }

    if (message.length < 12) {
        showToast('Please add a few details so the developer knows what went wrong.', 'error');
        return;
    }

    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Sending...';
    }

    try {
        const response = await apiFetch('/api/v1/admin/support-request', {
            method: 'POST',
            body: {
                category,
                subject,
                message,
                pageUrl: getSafeCurrentPageUrl()
            }
        });

        if (response?.supportEmail) {
            supportMetaCache.supportEmail = response.supportEmail;
            syncSupportMetaUI();
        }

        document.getElementById('supportRequestForm')?.reset();
        const replyField = document.getElementById('supportReplyTo');
        const user = getUser();
        if (replyField) {
            replyField.value = user?.email || 'Signed in account';
        }
        closeSupportModal();
        showToast(response?.message || 'Your support request was sent successfully.');
    } catch (error) {
        showToast(error.message || 'We could not send your support request right now.', 'error');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = 'Send to Developer';
        }
    }
}

// ── Admin Theme Switcher (testing account only) ──────────────────────────────
// Lets the internal testing account flip between admin dashboard color themes,
// live, without a page reload. Every other tenant never sees this UI — the
// backend also refuses the PATCH for anyone whose tenant isn't is_test_account,
// so this stays testing-account-only even if the request is called directly.
const ADMIN_THEMES = [
    { id: 'light',    label: 'Light',    bg: '#f8fafc', accent: '#7e22ce' },
    { id: 'dark',     label: 'Dark',     bg: '#0f1117', accent: '#a855f7' },
    { id: 'midnight', label: 'Midnight', bg: '#0a0a0f', accent: '#8b5cf6' },
    { id: 'ocean',    label: 'Ocean',    bg: '#f0f9fb', accent: '#0891b2' }
];

function applyAdminTheme(theme) {
    document.documentElement.setAttribute('data-admin-theme', theme);
    try { localStorage.setItem('icss_admin_theme', theme); } catch (error) { /* private-mode storage, ignore */ }
}

function renderAdminThemeWidget(activeTheme) {
    const host = document.getElementById('adminThemeOptions');
    const section = document.getElementById('adminAppearanceSection');
    if (!host || !section || host.children.length) return;
    section.hidden = false;
    let savedTheme = activeTheme;
    const status = document.getElementById('adminAppearanceStatus');
    const update = theme => host.querySelectorAll('button').forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.theme === theme));
    });
    ADMIN_THEMES.forEach(theme => {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'appearance-option'; button.dataset.theme = theme.id;
        button.innerHTML = `<span class="appearance-swatch" style="background:linear-gradient(135deg, ${theme.bg}, ${theme.accent})" aria-hidden="true"></span><span>${theme.label}</span>`;
        button.addEventListener('click', async () => {
            const previous = savedTheme;
            host.querySelectorAll('button').forEach(item => { item.disabled = true; });
            applyAdminTheme(theme.id); update(theme.id); status.textContent = 'Saving theme…';
            try {
                await apiFetch(`/api/v1/tenants/${getTenantSlug()}/admin-theme`, { method: 'PATCH', body: { theme: theme.id } });
                savedTheme = theme.id; status.textContent = 'Theme saved.';
            } catch (error) {
                applyAdminTheme(previous); update(previous); status.textContent = error.message || 'Theme could not be saved. Please try again.';
            } finally { host.querySelectorAll('button').forEach(item => { item.disabled = false; }); }
        });
        host.appendChild(button);
    });
    update(activeTheme);
}

async function initAdminThemeSwitcher() {
    if (!getToken() || !getTenantSlug()) return;
    try {
        const data = await apiFetch(`/api/v1/tenants/${getTenantSlug()}/admin-theme`);
        applyAdminTheme(data.admin_theme || 'light');
        if (data.is_test_account) renderAdminThemeWidget(data.admin_theme || 'light');
    } catch (error) {
        // Not fatal — the page just keeps whatever theme bootstrapAdminTheme() applied.
        console.warn('Admin theme sync skipped:', error.message);
    }
}

// ── Mobile Navigation ─────────────────────────────────────────────────────────
function openSidebar() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    if (!sidebar) return;
    sidebar.classList.add('open');
    document.getElementById('hamburgerBtn')?.setAttribute('aria-expanded', 'true');
    if (backdrop) backdrop.classList.add('show');
}

function closeSidebar() {
    const sidebar = document.getElementById('sidebar');
    const backdrop = document.getElementById('sidebarBackdrop');
    if (!sidebar) return;
    sidebar.classList.remove('open');
    document.getElementById('hamburgerBtn')?.setAttribute('aria-expanded', 'false');
    if (backdrop) backdrop.classList.remove('show');
}

function toggleSidebar() {
    const sidebar = document.getElementById('sidebar');
    if (!sidebar) return;
    if (sidebar.classList.contains('open')) {
        closeSidebar();
        return;
    }
    openSidebar();
}

function setupMobileNav() {
    const hamburger = document.getElementById('hamburgerBtn');
    const sidebar   = document.getElementById('sidebar');
    const backdrop  = document.getElementById('sidebarBackdrop');
    if (!hamburger || !sidebar) return;

    hamburger.addEventListener('click', () => toggleSidebar());
    if (backdrop) {
        backdrop.addEventListener('click', () => closeSidebar());
    }
    window.ICSSMobileNavigation?.({ trigger: hamburger, drawer: sidebar, onOpen: openSidebar, onClose: closeSidebar, breakpoint: 900 });
}

window.openSidebar = openSidebar;
window.closeSidebar = closeSidebar;
window.toggleSidebar = toggleSidebar;

// Auto-init mobile nav on every page (runs after DOM ready)
document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.logout-btn').forEach((button) => {
        button.addEventListener('click', logout);
    });
    setupMobileNav();
    const nav = document.querySelector('.sidebar-nav');
    if (nav && getToken() && ['tenant_admin', 'staff'].includes(getUser()?.role)) {
        const entries = [['clients.html', 'Clients'], ['invoices.html', 'Invoices']];
        if (getUser()?.role === 'tenant_admin') entries.push(['booking-forms.html', 'Booking Forms'], ['newsletter.html', 'Newsletter']);
        if (canOpenPatients()) entries.push(['patients.html', 'Patients']);
        for (const [href, label] of entries) {
            if (nav.querySelector(`[href="${href}"]`)) continue;
            const link = document.createElement('a');
            link.href = href;
            link.className = 'nav-item' + (location.pathname.endsWith('/' + href) ? ' active' : '');
            const icon = document.createElement('span');
            icon.className = 'nav-icon';
            link.append(icon, ' ' + label);
            const bookings = nav.querySelector('[href="bookings.html"]');
            if (href === 'clients.html' && bookings) bookings.after(link);
            else nav.appendChild(link);
        }
    }
    const shopNav = document.querySelector('.sidebar-nav');
    if (shopNav && getToken() && ['tenant_admin', 'staff'].includes(getUser()?.role) && !shopNav.querySelector('[href="shop.html"]')) {
        const link = document.createElement('a');
        link.href = 'shop.html';
        link.className = 'nav-item' + (location.pathname.endsWith('/shop.html') ? ' active' : '');
        link.innerHTML = '<span class="nav-icon" aria-hidden="true"></span> <span>Shop</span>';
        const after = shopNav.querySelector('[href="services.html"]');
        if (after) after.after(link); else shopNav.appendChild(link);
    }
    ensureCustomDomainEntry();
    ensureHelpMenuEntry();
    polishAdminNavigation();
    if (getToken() && document.querySelector('.sidebar-nav')) {
        ensureSupportModal();
    }
    initAdminThemeSwitcher();
    window.ICSSPageHelp?.mount(document.querySelector('.page-header'), location.pathname.split('/').pop() || 'index.html');
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && document.getElementById('supportModal')?.classList.contains('open')) {
            closeSupportModal();
        }
    });
});

// Custom domain add-on: nav entry plus a short card on Settings and the Website Builder,
// shown only when the platform has switched the feature on.
async function ensureCustomDomainEntry() {
    if (!getToken() || getUser()?.role !== 'tenant_admin') return;
    const page = location.pathname.split('/').pop() || 'index.html';
    let enabled = null;
    try {
        const cached = JSON.parse(sessionStorage.getItem('icss.cd.enabled') || 'null');
        if (cached && Date.now() - cached.at < 10 * 60 * 1000) enabled = cached.enabled;
    } catch { /* storage unavailable */ }
    if ((enabled === null || page === 'settings.html') && ['settings.html', 'customize.html', 'custom-domain.html'].includes(page)) {
        try {
            const status = await apiFetch('/api/v1/custom-domain');
            enabled = Boolean(status.enabled);
            if (!enabled && status.requestedAtSignup && page === 'settings.html') {
                const header = document.querySelector('.page-header');
                if (header && !document.getElementById('domainPreference')) {
                    const info = document.createElement('a');
                    info.id = 'domainPreference';
                    info.className = 'card';
                    info.style.display = 'block';
                    info.href = '/guides/domains';
                    info.textContent = 'Professional selected at signup · Custom domains coming soon. No add-on charge yet. Learn more →';
                    header.after(info);
                }
            }
            sessionStorage.setItem('icss.cd.enabled', JSON.stringify({ enabled, at: Date.now() }));
        } catch { enabled = false; }
    }
    if (!enabled) return;
    const nav = document.querySelector('.sidebar-nav');
    if (nav && !nav.querySelector('[href="custom-domain.html"]')) {
        const link = document.createElement('a');
        link.href = 'custom-domain.html';
        link.className = 'nav-item' + (page === 'custom-domain.html' ? ' active' : '');
        link.innerHTML = '<span class="nav-icon" aria-hidden="true"></span> <span>Custom domain</span>';
        const after = nav.querySelector('[href="customize.html"]');
        if (after) after.after(link); else nav.appendChild(link);
        polishAdminNavigation();
    }
    if (['settings.html', 'customize.html'].includes(page) && !document.getElementById('customDomainEntry')) {
        const header = document.querySelector('.page-header');
        if (!header) return;
        const card = document.createElement('a');
        card.id = 'customDomainEntry';
        card.href = 'custom-domain.html';
        card.className = 'card';
        card.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:12px;padding:14px 18px;margin:0 0 16px;text-decoration:none;color:inherit';
        const text = document.createElement('span');
        const strong = document.createElement('strong');
        strong.textContent = 'Use your own web address';
        text.append(strong, document.createElement('br'), 'Connect a domain you own — manage your custom domain.');
        const arrow = document.createElement('span');
        arrow.textContent = '→';
        card.append(text, arrow);
        header.after(card);
    }
}

// One visual language across every existing admin navigation entry.
function polishAdminNavigation() {
    const icons = { 'index.html': 'dashboard', 'bookings.html': 'calendar', 'clients.html': 'users', 'patients.html': 'users', 'newsletter.html': 'users', 'availability.html': 'calendar', 'settings.html': 'settings', 'customize.html': 'layout', 'services.html': 'box', 'booking-forms.html': 'pen', 'tenants.html': 'building', 'contracts.html': 'pen', 'invoices.html': 'receipt', 'shop.html': 'bag', 'custom-domain.html': 'globe' };
    document.querySelectorAll('.sidebar-nav .nav-item').forEach(item => {
        const key = (item.getAttribute('href') || '').split('?')[0].split('/').pop();
        const icon = icons[key] || (item.id === 'helpNavBtn' ? 'help' : null);
        if (!icon) return;
        const holder = item.querySelector('.nav-icon');
        if (holder) {
            holder.setAttribute('aria-hidden', 'true');
            holder.innerHTML = `<svg width="20" height="20"><use href="/icons/ui.svg#${icon}"></use></svg>`;
        }
        if (item.classList.contains('active')) item.setAttribute('aria-current', 'page');
    });
    const paintIcon = (element, icon, size = 22) => {
        if (element) { element.setAttribute('aria-hidden', 'true'); element.innerHTML = `<svg width="${size}" height="${size}"><use href="/icons/ui.svg#${icon}"></use></svg>`; }
    };
    document.querySelectorAll('.stat-icon').forEach(element => {
        paintIcon(element, element.classList.contains('cancelled-icon') ? 'close' : 'calendar');
    });
    document.querySelectorAll('.action-card').forEach(item => {
        const key = (item.getAttribute('href') || '').split('?')[0].split('/').pop();
        paintIcon(item.querySelector('.action-icon'), item.id === 'bookingPageLink' ? 'monitor' : item.id === 'reportIssueBtn' ? 'help' : icons[key] || 'settings', 24);
    });
    document.querySelectorAll('.sidebar-brand img').forEach(img => { img.src = '/admin/icons/app-192-v2.png'; });
    const button = document.getElementById('hamburgerBtn');
    if (button) { button.setAttribute('aria-controls', 'sidebar'); button.setAttribute('aria-expanded', 'false'); }
}

function requestAdminTutorial(kind) {
    if (!['dashboard', 'builder'].includes(kind)) return;
    // Short-lived, one-use intent created only by an explicit Settings action.
    try { sessionStorage.setItem('icss_manual_tour', JSON.stringify({ kind, at: Date.now() })); }
    catch { showToast('Please allow session storage to start a walkthrough.', 'error'); return; }
    const tenant = getTenantSlug();
    const query = tenant ? '?tenant=' + encodeURIComponent(tenant) : '';
    location.href = (kind === 'builder' ? 'customize.html' : 'index.html') + query;
}
function consumeAdminTutorial(kind) {
    try {
        const intent = JSON.parse(sessionStorage.getItem('icss_manual_tour') || 'null');
        if (!intent || intent.kind !== kind) return false;
        sessionStorage.removeItem('icss_manual_tour');
        return Date.now() >= intent.at && Date.now() - intent.at < 60000;
    } catch { return false; }
}
document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-start-tutorial]').forEach(button => {
        button.addEventListener('click', () => requestAdminTutorial(button.dataset.startTutorial));
    });
});
