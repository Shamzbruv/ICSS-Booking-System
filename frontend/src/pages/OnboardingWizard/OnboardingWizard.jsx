// src/pages/OnboardingWizard/OnboardingWizard.jsx
//
// Multi-step onboarding. Persists progress to localStorage so the user
// can safely close the tab and return exactly where they left off.
//
// IMPORTANT: password is NEVER persisted to localStorage.
// If the user refreshes mid-flow, they must re-enter it at Step 0.
//
// Steps:
//   0 → Business Basics (name, owner, email, password)
//   1 → Choose Theme (redirects to ThemeSelector page)
//   2 → PayPal Subscription Checkout ($31.67/mo — 7-day free trial)
//   3 → Success / Provisioning Wait

import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import s from './OnboardingWizard.module.css';
import { api } from '../../api';


// PayPal plan config — read from Vite env so changes don't require code edits
const PAYPAL_CLIENT_ID = import.meta.env.VITE_PAYPAL_CLIENT_ID || '';
const MONTHLY_PRICE_USD = Number(import.meta.env.VITE_PAYPAL_MONTHLY_PRICE_USD || 31.67).toFixed(2);
const TERMS_VERSION = '2026-05-05';
const TERMS_URL = '/terms';

const TOTAL_STEPS = 3;

function StepDots({ current }) {
  return (
    <div className={s.wizard__steps} aria-hidden="true">
      {Array.from({ length: TOTAL_STEPS }).map((_, i) => (
        <div
          key={i}
          className={`${s['wizard__step-dot']} ${i < current ? s['wizard__step-dot--done'] : i === current ? s['wizard__step-dot--active'] : ''}`}
        />
      ))}
    </div>
  );
}

// ── Step 0: Business Basics ──────────────────────────────────────────────────
function PlanSummary({ professional }) {
  const [available, setAvailable] = useState(null);
  useEffect(() => {
    if (!professional) return;
    let live = true;
    fetch("/api/v1/payments/paypal/signup-availability", { cache: "no-store" }).then(r => r.ok ? r.json() : Promise.reject()).then(r => { if (live) setAvailable(r.professional === true); }).catch(() => { if (live) setAvailable(false); });
    return () => { live = false; };
  }, [professional]);
  return <p className={s.planSummary} aria-live="polite">
    {professional ? <>
      <strong>Professional · US$56.66/month</strong>
      <span>One PayPal subscription covers your booking platform and connection of one domain you own. No domain is supplied by ICSS. If you do not have one, buy and renew it directly with a registrar such as <a href="https://www.namecheap.com/domains/" target="_blank" rel="noopener noreferrer">Namecheap</a>. {available === false && "Professional checkout is being prepared. "} <a href="/guides/domains" target="_blank" rel="noopener noreferrer">See setup details ↗</a></span>
    </> : <><strong>Standard · 7 days free</strong>, then US${MONTHLY_PRICE_USD} per month. Cancel anytime.</>}
  </p>;
}

function StepBasics({ data, onChange, onNext, invite }) {
  const [err, setErr] = useState('');

  // password is in a ref to keep it out of localStorage persistence entirely
  const passwordRef = useRef('');

  const submit = () => {
    const pw = passwordRef.current;
    if (!data.businessName.trim() || !data.ownerName.trim() || !data.email.trim() || !pw) {
      return setErr('All fields are required.');
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email.trim())) return setErr('Enter a valid email address.');
    if (pw.length < 8) return setErr('Password must be at least 8 characters.');
    if (!data.termsAccepted) return setErr('You must accept the Terms & Conditions before continuing.');
    setErr('');
    // Store password into data only in memory, never in localStorage
    onChange('password', pw);
    onNext();
  };

  return (
    <>
      <h1 className={s.wizard__title}>{data.professional ? "Start Professional" : "Start your free trial"}</h1>
      {invite ? <PrivatePlanSummary /> : <>
      <fieldset className={s.planChoices}>
        <legend>Choose your plan</legend>
        {['Standard', 'Professional'].map(name => (
          <label key={name}>
            <input type="radio" name="plan" checked={Boolean(data.professional) === (name === 'Professional')}
              onChange={() => onChange('professional', name === 'Professional')} />
            {name}
          </label>
        ))}
      </fieldset>
      <PlanSummary professional={data.professional} />
      </>}
      <div className={s.wizard__field}>
        <label className={s.wizard__label} htmlFor="business-name">Business Name</label>
        <input id="business-name" autoComplete="organization" required value={data.businessName} onChange={e => onChange('businessName', e.target.value)} placeholder="e.g. Luxe Hair Studio" />
      </div>
      <div className={s.wizard__field}>
        <label className={s.wizard__label} htmlFor="owner-name">Your Full Name</label>
        <input id="owner-name" autoComplete="name" required value={data.ownerName} onChange={e => onChange('ownerName', e.target.value)} placeholder="e.g. Jordan Clarke" />
      </div>
      <div className={s.wizard__field}>
        <label className={s.wizard__label} htmlFor="email">Email Address</label>
        <input type="email" id="email" autoComplete="email" required value={data.email} readOnly={Boolean(invite)} onChange={e => onChange('email', e.target.value)} placeholder="you@example.com" />
        {invite && <p className={s.wizard__hint}>This private link is set up for this email address.</p>}
      </div>
      <div className={s.wizard__field}>
        <label className={s.wizard__label} htmlFor="password">Password</label>
        {/* Uncontrolled input — value never enters state or localStorage */}
        <input
          type="password" id="password" autoComplete="new-password" minLength={8} required
          placeholder="Min 8 characters"
          onChange={e => { passwordRef.current = e.target.value; }}
        />
      </div>
      <label className={s.wizard__consent}>
        <input
          type="checkbox"
          checked={Boolean(data.termsAccepted)}
          onChange={e => onChange('termsAccepted', e.target.checked)}
        />
        <span>
          I have read and accept the <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">Terms &amp; Conditions</a> before creating my account.
        </span>
      </label>
      <p className={s.wizard__hint}>The full terms open in a new tab so you can review them before continuing.</p>
      {err && <p role="alert" className={s.wizard__error}>{err}</p>}
      <div className={s.wizard__actions}>
        <button className={`${s.btn} ${s['btn--primary']}`} onClick={submit} disabled={!data.termsAccepted}>Continue →</button>
      </div>
    </>
  );
}

// ── Step 1: Theme Selection (delegates to ThemeSelector page) ────────────────
function StepTheme({ data, onSelect, preferred, onPreferredUsed, onNext, onBack }) {
  const [themes,setThemes] = useState([]);
  const [loading,setLoading] = useState(true);
  const [error,setError] = useState('');
  const loadThemes = () => { setLoading(true); setError(''); api.themes().then(result=>setThemes(result.themes||[])).catch(()=>setError('We could not load the themes. Please try again.')).finally(()=>setLoading(false)); };
  useEffect(loadThemes,[]);
  const preferredTheme = preferred ? themes.find(theme => theme.template_path === '/demo/' + preferred) : null;
  useEffect(() => {
    if (!preferredTheme) return;
    onSelect(preferredTheme);
    onPreferredUsed();
  }, [preferredTheme, onSelect, onPreferredUsed]);
  const selectedTheme = themes.find(theme => theme.id === data.themeId);
  const orderedThemes = selectedTheme ? [selectedTheme, ...themes.filter(theme => theme.id !== selectedTheme.id)] : themes;
  return (
    <>
      <h1 className={s.wizard__title}>Pick your starter theme</h1>
      <p className={s.wizard__subtitle}>Preview a booking page or a full website before choosing. You can customise your design after setup.</p>
      <div className={s.starterGrid}>
        {loading && <p role="status">Loading themes…</p>}
        {error && <div role="alert"><p>{error}</p><button type="button" className={`${s.btn} ${s['btn--ghost']}`} onClick={loadThemes}>Try again</button></div>}
        {!loading && !error && !themes.length && <p>No themes are available yet. Please contact support for help.</p>}
        {orderedThemes.map(theme => (
          <article className={s.starterCard} key={theme.id} data-selected={data.themeId === theme.id}>
            {theme.preview_image_url && <img src={theme.preview_image_url} alt="" width="960" height="600" loading="lazy" />}
            <div className={s.starterBody}>
              <span>{theme.category}</span><strong>{theme.name}</strong>
              {theme.visual_config?.summary && <p>{theme.visual_config.summary}</p>}
              <div className={s.starterActions}>
                <button type="button" aria-pressed={data.themeId === theme.id} aria-label={`Select ${theme.name}`} onClick={() => onSelect(theme)}>{data.themeId === theme.id ? 'Selected' : 'Select'}</button>
                {/^\/demo\/[a-z-]+$/.test(theme.template_path || '') && <a href={theme.template_path} target="_blank" rel="noopener">Live preview <span aria-hidden="true">↗</span></a>}
              </div>
            </div>
          </article>
        ))}
      </div>
      <div className={s.wizard__actions}>
        <button className={`${s.btn} ${s['btn--ghost']}`} onClick={onBack}>← Back</button>
        <button className={`${s.btn} ${s['btn--primary']}`} onClick={onNext} disabled={!selectedTheme}>
          Launch Subscription →
        </button>
      </div>
    </>
  );
}

// ── Step 2: PayPal Checkout ──────────────────────────────────────────────────
function StepPayPal({ data, onNext }) {
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [signupToken, setSignupToken] = useState(null);

  // Guard against firing twice in StrictMode
  const initiated = useRef(false);

  const startSubscription = async () => {
    if (initiated.current) return;
    initiated.current = true;
    setLoading(true);
    setErr('');

    // Require password to be present — it won't be if the user refreshed after Step 0
    if (!data.password) {
      setErr('Session expired. Please go back and re-enter your password.');
      setLoading(false);
      initiated.current = false;
      return;
    }

    if (!data.termsAccepted) {
      setErr('You must accept the Terms & Conditions before continuing.');
      setLoading(false);
      initiated.current = false;
      return;
    }

    try {
      const res = await api.createPendingSignup({
        tenant_name:      data.businessName,
        admin_email:      data.email,
        admin_password:   data.password,
        admin_owner_name: data.ownerName,
        theme_id:         data.themeId || null,
        plan_id:          data.professional ? 'professional' : 'starter',
        custom_domain_interest: data.professional === true,
        terms_accepted:   Boolean(data.termsAccepted),
        terms_version:    TERMS_VERSION,
      });
      setSignupToken(res.signup_token);
      localStorage.setItem('icss_signup_token', res.signup_token);
      localStorage.setItem('icss_signup_email', data.email);
      loadPayPalSDK(res.signup_token, {
        planId: res.paypal_plan_id,
        clientId: res.paypal_client_id,
      });
    } catch (e) {
      setErr(e.message);
      setLoading(false);
      initiated.current = false;
    }
  };

  const loadPayPalSDK = (token, config) => {
    const clientId = config?.clientId || PAYPAL_CLIENT_ID;
    const planId = config?.planId;
    if (!planId || !clientId) { setErr("This subscription is currently unavailable. Please try again later."); setLoading(false); setSignupToken(null); initiated.current = false; return; }

    // Reuse an already-loaded SDK instead of appending a second script tag
    const existing = document.getElementById('paypal-sdk-script');
    if (window.paypal && existing?.dataset.clientId === clientId) {
      renderButtons(token, planId);
      return;
    }
    if (existing) existing.remove();

    const script = document.createElement('script');
    script.id  = 'paypal-sdk-script';
    script.dataset.clientId = clientId;
    script.src = `https://www.paypal.com/sdk/js?client-id=${clientId}&vault=true&intent=subscription`;
    script.dataset.sdkIntegrationSource = 'button-factory';
    script.async = true;
    script.onload = () => renderButtons(token, planId);
    script.onerror = () => {
      setErr('Failed to load PayPal. Please refresh and try again.');
      setLoading(false);
    };
    document.body.appendChild(script);
  };

  const renderButtons = (token, planId) => {
    setLoading(false);
    const containerId = 'paypal-button-container';
    const container = document.getElementById(containerId);
    if (container) container.innerHTML = '';

    window.paypal.Buttons({
      style: { shape: 'rect', color: 'blue', layout: 'vertical', label: 'subscribe' },
      createSubscription: (_data, actions) =>
        actions.subscription.create({ plan_id: planId, custom_id: token }),
      onApprove: async (authData) => {
        try {
          await api.approvePayPalSubscription({
            signup_token: token,
            subscription_id: authData.subscriptionID
          });
        } catch (e) {
          console.warn('Manual provisioning trigger failed, relying on webhook.', e);
        }
        onNext();
      },
      onError: () => setErr('PayPal checkout encountered an error. Please try again.'),
    }).render(`#${containerId}`);
  };

  const containerId = 'paypal-button-container';

  return (
    <>
      <h1 className={s.wizard__title}>{data.professional ? "Start Professional" : "Start your free trial"}</h1>
      <PlanSummary professional={data.professional} />
      <div style={{ padding: '24px', textAlign: 'center', background: 'var(--color-surface-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' }}>
        <p style={{ fontSize: 13, color: 'var(--color-text-muted)', marginBottom: 16 }}>
          ICSS Bookings — {data.professional ? "Professional" : "Standard"} Monthly Plan
        </p>
        {/* PayPal Smart Buttons mount here once SDK loads */}
        <div id={containerId} style={{ marginTop: 8 }} />
        {!signupToken && (
          <button
            className={`${s.btn} ${s['btn--primary']}`}
            onClick={startSubscription}
            disabled={loading}
            style={{ width: '100%', marginTop: 12 }}
          >
            {loading ? 'Connecting to PayPal…' : '🅿️ Proceed to Payment'}
          </button>
        )}
        <p className={s.wizard__hint} style={{ marginTop: 12 }}>
          By continuing with checkout, you confirm your acceptance of the <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">Terms &amp; Conditions</a>.
        </p>
      </div>
      {err && <p role="alert" className={s.wizard__error}>{err}</p>}
    </>
  );
}

// ── Private signup link (billed outside PayPal) ─────────────────────────────
function PrivatePlanSummary() {
  return <p className={s.planSummary} aria-live="polite">
    <strong>Standard · private signup · 7 days free</strong>
    <span>Your plan was arranged directly with iCreate Solutions &amp; Services. No PayPal needed: after your free trial you are billed monthly by invoice.</span>
  </p>;
}

function StepPrivate({ data, invite, onNext }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [signIn, setSignIn] = useState(false);
  const start = async () => {
    if (!data.password) return setErr('Session expired. Please go back and re-enter your password.');
    if (!data.termsAccepted) return setErr('You must accept the Terms & Conditions before continuing.');
    setBusy(true); setErr(''); setSignIn(false);
    try {
      const res = await api.privateSignup({
        invite:           invite.token,
        tenant_name:      data.businessName,
        admin_email:      data.email,
        admin_password:   data.password,
        admin_owner_name: data.ownerName,
        theme_id:         data.themeId || null,
        terms_accepted:   Boolean(data.termsAccepted),
        terms_version:    TERMS_VERSION,
      });
      localStorage.setItem('icss_signup_token', res.signup_token);
      localStorage.setItem('icss_signup_email', data.email);
      localStorage.removeItem(INVITE_KEY);
      onNext();
    } catch (e) {
      setErr(e.message);
      setSignIn(Boolean(e.data?.sign_in));
      setBusy(false);
    }
  };
  return (
    <>
      <h1 className={s.wizard__title}>Start your free trial</h1>
      <PrivatePlanSummary />
      <div style={{ padding: '24px', textAlign: 'center', background: 'var(--color-surface-2)', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-border)' }}>
        <p style={{ fontSize: 13, color: 'var(--color-text-muted)', marginBottom: 16 }}>
          ICSS Bookings — Standard Monthly Plan for {data.businessName || 'your business'}
        </p>
        <button className={`${s.btn} ${s['btn--primary']}`} onClick={start} disabled={busy} style={{ width: '100%' }}>
          {busy ? 'Setting up your account…' : 'Start my account →'}
        </button>
        <p className={s.wizard__hint} style={{ marginTop: 12 }}>
          By continuing, you confirm your acceptance of the <a href={TERMS_URL} target="_blank" rel="noopener noreferrer">Terms &amp; Conditions</a>.
        </p>
      </div>
      {err && <p role="alert" className={s.wizard__error}>{err} {signIn && <a href="/admin/login.html">Sign in</a>}</p>}
    </>
  );
}

// ── Step 3: Success ──────────────────────────────────────────────────────────
function StepSuccess({ navigate }) {
  useEffect(() => {
    const t = setTimeout(() => navigate('/provisioning'), 2000);
    return () => clearTimeout(t);
  }, [navigate]);
  return (
    <div style={{ textAlign: 'center' }}>
      <div className={s['wizard__success-icon']}>🎉</div>
      <h1 className={s.wizard__title}>You're in!</h1>
      <p className={s.wizard__subtitle}>We're building your booking platform in the background. This takes about 10 seconds.</p>
    </div>
  );
}

// ── Main Wizard Shell ────────────────────────────────────────────────────────
const PERSIST_KEY = 'icss_onboarding';
const INVITE_KEY = 'icss_private_invite';

// Fields safe to persist across refreshes (password is explicitly excluded)
const SAFE_FIELDS = ['professional', 'businessName', 'ownerName', 'email', 'themeId', 'themeName', 'termsAccepted'];

export default function OnboardingWizard() {
  const navigate = useNavigate();
  const requestedPlan = new URLSearchParams(window.location.search).get('plan');
  const explicitPlan = ['standard', 'professional'].includes(requestedPlan);
  const [preferred, setPreferred] = useState(() => {
    const key = new URLSearchParams(window.location.search).get('template') || '';
    return /^[a-z-]{1,48}$/.test(key) ? key : '';
  });

  const [inviteToken] = useState(() => {
    const fromLink = new URLSearchParams(window.location.search).get('invite') || '';
    if (/^[A-Za-z0-9_-]{24,128}$/.test(fromLink)) { localStorage.setItem(INVITE_KEY, fromLink); return fromLink; }
    return localStorage.getItem(INVITE_KEY) || '';
  });
  const [invite, setInvite] = useState(null);
  const [inviteError, setInviteError] = useState('');

  const [step, setStep] = useState(() => {
    if (preferred || explicitPlan) return 0;
    if (new URLSearchParams(window.location.search).get('invite')) return 0;
    try {
      const saved = localStorage.getItem(PERSIST_KEY);
      return saved ? (JSON.parse(saved).step ?? 0) : 0;
    } catch { return 0; }
  });

  const [data, setData] = useState(() => {
    try {
      const saved = localStorage.getItem(PERSIST_KEY);
      const parsed = saved ? JSON.parse(saved).data : {};
      return {
        professional: explicitPlan ? requestedPlan === 'professional' : parsed.professional === true,
        businessName: parsed.businessName || '',
        ownerName:    parsed.ownerName    || '',
        email:        parsed.email        || '',
        password:     '', // Never restored from storage
        themeId:      parsed.themeId      || '',
        themeName:    parsed.themeName    || '',
        termsAccepted: Boolean(parsed.termsAccepted),
      };
    } catch {
      return { professional: requestedPlan === 'professional', businessName: '', ownerName: '', email: '', password: '', themeId: '', themeName: '', termsAccepted: false };
    }
  });

  // Persist only safe fields — password is never written
  useEffect(() => {
    const safeSave = Object.fromEntries(SAFE_FIELDS.map(k => [k, data[k]]));
    localStorage.setItem(PERSIST_KEY, JSON.stringify({ step, data: safeSave }));
    // Once applied, a plan link must not override a later choice on refresh.
    const url = new URL(window.location.href);
    if (url.searchParams.has('plan')) {
      url.searchParams.delete('plan');
      window.history.replaceState(window.history.state, '', url);
    }
  }, [step, data]);

  // Private signup link: check it and lock the account to its email.
  useEffect(() => {
    if (!inviteToken) return;
    let live = true;
    api.privateInvite(inviteToken).then(res => {
      if (!live) return;
      setInvite({ token: inviteToken, email: res.email });
      setData(d => ({ ...d, professional: false, email: res.email }));
    }).catch(e => {
      if (!live) return;
      localStorage.removeItem(INVITE_KEY);
      setInviteError(e.message);
    });
    return () => { live = false; };
  }, [inviteToken]);

  // Receive theme choice coming back from ThemeSelector
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const themeId   = params.get('theme_id');
    const themeName = params.get('theme_name');
    if (themeId) {
      setData(d => ({ ...d, themeId, themeName: decodeURIComponent(themeName || '') }));
      setStep(1);
    }
  }, []);

  const onChange = (key, value) => setData(d => ({ ...d, [key]: value }));
  const selectTheme = (theme) => setData(d => ({ ...d, themeId: theme.id, themeName: theme.name }));
  const onNext   = () => setStep(s => Math.min(s + 1, TOTAL_STEPS));
  const onBack   = () => setStep(s => Math.max(s - 1, 0));

  const renderStep = () => {
    switch (step) {
      case 0: return <StepBasics  data={data} onChange={onChange} onNext={onNext} invite={invite} />;
      case 1: return <StepTheme data={data} onSelect={selectTheme} preferred={preferred} onPreferredUsed={() => setPreferred('')} onNext={onNext} onBack={onBack} />;
      case 2: return invite ? <StepPrivate data={data} invite={invite} onNext={onNext} /> : <StepPayPal  data={data} onNext={onNext} />;
      case 3: return <StepSuccess navigate={navigate} />;
      default: return null;
    }
  };

  return (
    <div className={s.wizard}>
      <nav className={s.wizard__nav} aria-label="Signup navigation"><a href="/">← Back to home</a><a href="/admin/login.html">Already a member? Sign in</a></nav>
      <div className={s.wizard__card}>
        <a href="/" className={s.wizard__logo} aria-label="ICSS Bookings home">
          <img src="/favicon.png" alt="" />
          <div className={s.wizard__brand}><strong>ICSS Bookings</strong><span>BY ICREATE SOLUTIONS &amp; SERVICES</span></div>
        </a>
        <StepDots current={step} />
        <p className={s['wizard__step-label']} role="status">{step < TOTAL_STEPS ? `Step ${step + 1} of 3 · ${['Your business', 'Your booking page', 'Your subscription'][step]}` : 'Setup complete'}</p>
        {inviteError && <p role="alert" className={s.wizard__error}>{inviteError}</p>}
        {inviteToken && !invite && !inviteError ? <p role="status">Checking your private signup link…</p> : renderStep()}
      </div>
      <p className={s.wizard__footer}>Built in Jamaica. Here to help.<br /><a href="https://wa.me/18765857469">Chat on WhatsApp</a> · <a href="mailto:icreatesolutions.ja@gmail.com">Email support</a></p>
    </div>
  );
}
