import { useCallback, useEffect, useState } from 'react';
import s from './PlatformConsole.module.css';
import { useConsole } from './ConsoleContext';

async function request(path = '', method = 'GET', body) {
  const response = await fetch('/api/v1/platform/signups' + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('icss_token') },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Request failed');
  return data;
}

const card = { border: '1px solid var(--pc-border)', borderRadius: 14, padding: 20, marginBottom: 20 };
const input = { width: '100%', padding: 10, border: '1px solid var(--pc-border)', borderRadius: 8, background: 'transparent', color: 'inherit', boxSizing: 'border-box' };
const when = value => (value ? new Date(value).toLocaleString() : '—');

function statusLabel(row) {
  if (row.status === 'provisioned') return ['Active', s['statusPill--active']];
  if (row.status === 'duplicate') return ['Duplicate', s['badge--danger']];
  if (row.job_status === 'failed') return ['Setup failed', s['badge--danger']];
  if (row.stuck) return ['Stuck', s['badge--danger']];
  if (row.status === 'payment_verified' || row.status === 'provisioning') return ['Setting up…', ''];
  return ['Waiting for payment', ''];
}

function ActivatePanel({ row, onDone, onCancel }) {
  const [reference, setReference] = useState('Fygaro subscription link');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const activate = async () => {
    if (!window.confirm(`Activate ${row.tenant_name} without PayPal? Only do this once their payment is set up.`)) return;
    setBusy(true); setError('');
    try {
      await request(`/${row.id}/activate`, 'POST', { reference, confirm: true });
      onDone();
    } catch (err) { setError(err.message); } finally { setBusy(false); }
  };
  return (
    <div style={{ ...card, marginTop: 12, marginBottom: 0 }}>
      <strong>Activate {row.tenant_name} with manual billing</strong>
      <p style={{ color: 'var(--pc-muted)', margin: '8px 0 12px' }}>
        Use this when the business pays outside PayPal. Their account is created exactly as after a PayPal signup,
        they get the “your platform is ready” email, and they sign in with the email and password they chose.
        You track their payments yourself.
      </p>
      <label style={{ display: 'block', fontSize: '0.85rem', marginBottom: 6 }}>Where did they pay?</label>
      <input style={input} value={reference} maxLength={200} onChange={(e) => setReference(e.target.value)} />
      {error && <p style={{ color: '#f87171' }}>{error}</p>}
      <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
        <button type="button" className={s.btnPrimary} disabled={busy || reference.trim().length < 3} onClick={activate}>{busy ? 'Activating…' : 'Activate business'}</button>
        <button type="button" className={s.btnGhost} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

export default function Signups() {
  const { platformUser } = useConsole();
  const isOwner = platformUser?.role === 'platform_owner';
  const [rows, setRows] = useState(null);
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [deleting, setDeleting] = useState(null);

  const remove = async (row) => {
    const paypalNote = row.paypal_subscription_id ? `\n\nIts PayPal subscription (${row.paypal_subscription_id}) will be cancelled so they are not billed.` : '';
    if (!window.confirm(`Delete the signup for ${row.tenant_name} (${row.admin_email})? This cannot be undone.${paypalNote}`)) return;
    setDeleting(row.id); setError(''); setNotice('');
    try {
      const result = await request(`/${row.id}/delete`, 'POST', { confirm: true });
      setNotice(`Deleted the signup for ${row.tenant_name}.${result.paypal ? ` PayPal subscription: ${result.paypal}.` : ''}`);
      load();
    } catch (err) { setError(err.message); } finally { setDeleting(null); }
  };

  const load = useCallback(() => {
    setError('');
    request(query ? `?q=${encodeURIComponent(query)}` : '').then((data) => setRows(data.signups)).catch((err) => setError(err.message));
  }, [query]);
  useEffect(() => { load(); }, [load]);

  return (
    <div className={s.view}>
      <div className={s.view__header}><h2 className={s.view__title}>Signups</h2></div>
      <p style={{ color: 'var(--pc-muted)', marginTop: 0 }}>Signups from the last 30 days. Activate one by hand when a business pays outside PayPal.</p>
      <form style={{ display: 'flex', gap: 10, marginBottom: 16 }} onSubmit={(e) => { e.preventDefault(); setQuery(search.trim()); }}>
        <input style={input} placeholder="Search by email or business name" value={search} onChange={(e) => setSearch(e.target.value)} />
        <button type="submit" className={s.btnGhost}>Search</button>
      </form>
      {notice && <p style={{ color: '#4ade80' }}>{notice}</p>}
      {error && <p style={{ color: '#f87171' }}>{error}</p>}
      {!rows ? <p>Loading…</p> : !rows.length ? <p style={{ color: 'var(--pc-muted)' }}>No signups found.</p> : rows.map((row) => {
        const [label, tone] = statusLabel(row);
        const canActivate = isOwner && !row.paid_with_paypal && !['provisioned', 'provisioning', 'duplicate'].includes(row.status);
        const canDelete = isOwner && !['provisioned', 'provisioning'].includes(row.status);
        return (
          <div key={row.id} style={card}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
              <div>
                <strong>{row.tenant_name}</strong> <span className={`${s.statusPill} ${tone}`}>{label}</span>
                <div style={{ color: 'var(--pc-muted)', fontSize: '0.85rem', marginTop: 4 }}>
                  {row.admin_owner_name ? `${row.admin_owner_name} · ` : ''}{row.admin_email} · {row.signup_tier === 'professional' ? 'Professional' : 'Standard'}
                  {row.theme_name ? ` · ${row.theme_name}` : ''} · started {when(row.created_at)}
                </div>
                {row.paypal_subscription_id && <div style={{ fontSize: '0.85rem', marginTop: 4 }}>PayPal subscription: {row.paypal_subscription_id}</div>}
                {row.stuck && <div style={{ color: '#f87171', fontSize: '0.85rem', marginTop: 4 }}>Payment was confirmed but setup never started. Delete this signup if the business already has an account.</div>}
                {row.billing_method === 'manual' && <div style={{ fontSize: '0.85rem', marginTop: 4 }}>Manual billing: {row.manual_payment_reference}</div>}
                {row.job_status === 'failed' && row.job_error && <div style={{ color: '#f87171', fontSize: '0.85rem', marginTop: 4 }}>{row.job_error}</div>}
                {row.tenant_slug && row.status === 'provisioned' && <div style={{ fontSize: '0.85rem', marginTop: 4 }}><a href={`/${row.tenant_slug}`} target="_blank" rel="noreferrer">/{row.tenant_slug}</a></div>}
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                {canActivate && open !== row.id && <button type="button" className={s.btnPrimary} onClick={() => { setOpen(row.id); setNotice(''); }}>Activate without PayPal</button>}
                {canDelete && <button type="button" className={s.btnGhost} style={{ color: '#f87171' }} disabled={deleting === row.id} onClick={() => remove(row)}>{deleting === row.id ? 'Deleting…' : 'Delete'}</button>}
              </div>
            </div>
            {open === row.id && (
              <ActivatePanel row={row} onCancel={() => setOpen(null)} onDone={() => {
                setOpen(null);
                setNotice(`${row.tenant_name} is being set up. They will get an email when their account is ready.`);
                setTimeout(load, 2500);
              }} />
            )}
          </div>
        );
      })}
    </div>
  );
}
