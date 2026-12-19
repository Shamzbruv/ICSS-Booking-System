import { useCallback, useEffect, useState } from 'react';
import s from './PlatformConsole.module.css';
import { useConsole } from './ConsoleContext';

async function request(path = '', method = 'GET', body) {
  const response = await fetch('/api/v1/platform/custom-domains' + path, {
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
const GOOD = new Set(['active', 'complimentary']);
const BAD = new Set(['error', 'disabled', 'past_due', 'expired', 'refunded']);

function Pill({ value }) {
  if (!value) return <span className={s.badge}>none</span>;
  const tone = GOOD.has(value) ? s['statusPill--active'] : BAD.has(value) ? s['badge--danger'] : '';
  return <span className={`${s.statusPill} ${tone}`}>{value.replaceAll('_', ' ')}</span>;
}

function Stat({ label, value, warn }) {
  return (
    <div style={{ ...card, marginBottom: 0, padding: 14, minWidth: 120 }}>
      <div style={{ fontSize: '1.5rem', fontWeight: 700, color: warn && value ? '#f87171' : undefined }}>{value ?? 0}</div>
      <div style={{ color: 'var(--pc-muted)', fontSize: '0.8rem' }}>{label}</div>
    </div>
  );
}

function TenantDetail({ tenantId, isOwner, onChanged }) {
  const [data, setData] = useState(null);
  const [reason, setReason] = useState('');
  const [days, setDays] = useState(30);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(() => request('/tenants/' + tenantId).then(setData).catch(e => setMessage(e.message)), [tenantId]);
  useEffect(() => { load(); }, [load]);

  const act = (path, body = {}, confirmText) => async () => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true); setMessage('');
    try {
      const next = await request(`/tenants/${tenantId}${path}`, 'POST', { reason, ...body });
      setData(current => ({ ...current, ...next }));
      setMessage('Done. This change is in the audit log.');
      onChanged();
    } catch (e) { setMessage(e.message); } finally { setBusy(false); }
  };

  if (!data) return <p>{message || 'Loading…'}</p>;
  const { addon, domain } = data;
  const needsReason = reason.trim().length < 5;

  return (
    <div>
      <h3 style={{ marginTop: 0 }}>{data.tenant.name} <span className={s.table__slug}>/{data.tenant.slug}</span></h3>
      <p role="status" style={{ color: '#8d7cf7', minHeight: 20 }}>{message}</p>
      <div style={{ display: 'grid', gap: 16, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
        <section style={card}>
          <h4 style={{ marginTop: 0 }}>Add-on billing</h4>
          {addon ? (
            <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px' }}>
              <dt>Status</dt><dd><Pill value={addon.status} /> {addon.providerStatus && <span className={s.badge}>PayPal {addon.providerStatus}</span>}</dd>
              <dt>Covers site</dt><dd>{addon.coversRouting ? 'Yes' : `No (${addon.coverReason})`}</dd>
              <dt>Paid through</dt><dd>{when(addon.paidThrough)}</dd>
              <dt>Grace until</dt><dd>{when(addon.graceUntil)}</dd>
              <dt>Last payment</dt><dd>{addon.lastPaymentAmount != null ? `${addon.lastPaymentCurrency} ${addon.lastPaymentAmount} · ${when(addon.lastPaymentAt)}` : '—'}</dd>
              <dt>Subscription</dt><dd style={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>{addon.subscriptionId || '—'}</dd>
              {addon.compUntil && <><dt>Complimentary</dt><dd>until {when(addon.compUntil)} · {addon.compReason}</dd></>}
              {addon.needsReview && <><dt>Review</dt><dd style={{ color: '#f87171' }}>{addon.reviewReason}</dd></>}
              {addon.reconcileError && <><dt>Last check error</dt><dd>{addon.reconcileError}</dd></>}
              <dt>Last checked</dt><dd>{when(addon.lastReconciledAt)}</dd>
            </dl>
          ) : <p>No add-on.</p>}
        </section>
        <section style={card}>
          <h4 style={{ marginTop: 0 }}>Domain</h4>
          {domain ? (
            <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '4px 12px' }}>
              <dt>Address</dt><dd>{domain.hostname}</dd>
              <dt>Status</dt><dd><Pill value={domain.status} /> {domain.suspendedByPlatform && <span className={`${s.badge} ${s['badge--danger']}`}>suspended by ICSS</span>}</dd>
              <dt>DNS</dt><dd>{domain.dnsStatus || '—'}</dd>
              <dt>Certificate</dt><dd>{domain.sslStatus || '—'}</dd>
              <dt>Ownership</dt><dd>{domain.ownershipStatus || '—'}</dd>
              {domain.lastError && <><dt>Problem</dt><dd>{domain.lastError}</dd></>}
              {domain.disabledReason && <><dt>Disabled</dt><dd>{domain.disabledReason}</dd></>}
              <dt>Live since</dt><dd>{when(domain.activatedAt)}</dd>
              <dt>Last checked</dt><dd>{when(domain.lastCheckedAt)} ({domain.checkAttempts} checks)</dd>
            </dl>
          ) : <p>No domain connected.</p>}
        </section>
      </div>

      <section style={card}>
        <h4 style={{ marginTop: 0 }}>Actions</h4>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
          <button type="button" className={s.btnGhost} disabled={busy || !addon?.subscriptionId} onClick={act('/reconcile')}>Re-check PayPal</button>
          <button type="button" className={s.btnGhost} disabled={busy || !domain} onClick={act('/recheck')}>Re-check domain</button>
        </div>
        <label>Reason (required for the changes below, kept in the audit log)
          <textarea style={{ ...input, minHeight: 64 }} value={reason} maxLength={500} onChange={e => setReason(e.target.value)} />
        </label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
          {addon?.needsReview && <button type="button" className={s.btnGhost} disabled={busy || needsReason} onClick={act('/clear-review')}>Mark reviewed</button>}
          {isOwner && domain && !domain.suspendedByPlatform && <button type="button" className={s.btnGhost} disabled={busy || needsReason} onClick={act('/suspend', {}, 'Take this custom domain offline? The business keeps its ICSS link.')}>Suspend domain</button>}
          {isOwner && domain?.suspendedByPlatform && <button type="button" className={s.btnGhost} disabled={busy || needsReason} onClick={act('/resume')}>Lift suspension</button>}
          {isOwner && domain && <button type="button" className={`${s.btnPrimary} ${s['btnPrimary--danger']}`} disabled={busy || needsReason} onClick={act('/disconnect', {}, `Disconnect ${domain.hostname}? It will be held for 30 days before anyone else can claim it.`)}>Disconnect domain</button>}
          {isOwner && addon && ['active', 'past_due', 'pending_payment', 'pending_approval'].includes(addon.status) && <button type="button" className={`${s.btnPrimary} ${s['btnPrimary--danger']}`} disabled={busy || needsReason} onClick={act('/cancel-addon', { confirm: true }, 'Cancel this PayPal subscription now? PayPal must confirm it.')}>Cancel subscription</button>}
        </div>
        {isOwner && (
          <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--pc-border)' }}>
            <strong>Complimentary access</strong>
            <p style={{ color: 'var(--pc-muted)', margin: '4px 0 10px' }}>Time-limited, 1–90 days. Not allowed while a paid or pending add-on exists.</p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <input aria-label="Days" type="number" min="1" max="90" style={{ ...input, width: 90 }} value={days} onChange={e => setDays(e.target.value)} />
              <button type="button" className={s.btnGhost} disabled={busy || needsReason} onClick={act('/complimentary', { days: Number(days) })}>{addon?.status === 'complimentary' ? 'Extend' : 'Grant'}</button>
              {addon?.status === 'complimentary' && <button type="button" className={s.btnGhost} disabled={busy || needsReason} onClick={act('/complimentary/end')}>End now</button>}
            </div>
          </div>
        )}
      </section>

      <section style={card}>
        <h4 style={{ marginTop: 0 }}>History</h4>
        <div className={s.tableWrap}>
          <table className={s.table}>
            <thead><tr><th>Time</th><th>Area</th><th>Event</th><th>Change</th><th>Source</th></tr></thead>
            <tbody>
              {[...data.addonEvents.map(e => ({ ...e, area: 'billing' })), ...data.domainEvents.map(e => ({ ...e, area: 'domain' }))]
                .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).slice(0, 30)
                .map((e, i) => (
                  <tr key={i}>
                    <td>{when(e.created_at)}</td><td>{e.area}</td><td>{e.event_type}</td>
                    <td>{e.from_status || e.to_status ? `${e.from_status || '—'} → ${e.to_status || '—'}` : ''}{e.amount ? ` · ${e.currency} ${e.amount}` : ''}</td>
                    <td>{e.source}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

export default function CustomDomains() {
  const { platformUser } = useConsole();
  const isOwner = platformUser?.role === 'platform_owner';
  const [data, setData] = useState(null);
  const [selected, setSelected] = useState(null);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => request(search ? '?' + new URLSearchParams({ search }).toString() : '').then(setData).catch(e => setMessage(e.message)), [search]);
  useEffect(() => { load(); }, [load]);

  const runMaintenance = async () => {
    setBusy(true); setMessage('');
    try { const { result } = await request('/maintenance', 'POST', {}); setMessage(result?.skipped ? 'Custom domains are switched off, so nothing ran.' : 'Checks finished.'); await load(); }
    catch (e) { setMessage(e.message); } finally { setBusy(false); }
  };

  const problems = data ? [...data.config.checkoutProblems, ...data.config.provisioningProblems] : [];

  return (
    <div className={s.view}>
      <div className={s.view__header}><h2 className={s.view__title}>Custom domains</h2></div>
      <p role="status" style={{ color: '#8d7cf7', minHeight: 20 }}>{message}</p>
      {!data ? <p>Loading…</p> : (
        <>
          <section style={card}>
            <h3 style={{ marginTop: 0 }}>Custom domains are {data.config.enabled ? 'on' : 'off'}</h3>
            <p style={{ margin: '4px 0' }}>
              US${data.config.priceUsd.toFixed(2)}/month on PayPal (shown as J${Number(data.config.priceJmd).toLocaleString()} add-on) · {data.config.graceDays}-day grace after a failed payment ·
              {data.config.autoCancelWhenBaseEnds ? ' add-on cancels automatically when the main plan ends' : ' add-on is not cancelled automatically when the main plan ends'} · provider: {data.config.provider}
            </p>
            <p style={{ color: 'var(--pc-muted)', margin: '4px 0' }}>Switch on with the CUSTOM_DOMAINS_ENABLED variable on Railway. Prices and plan IDs are set there too, never here.</p>
            {problems.length > 0 && (
              <ul style={{ color: '#f87171' }}>{problems.map(p => <li key={p}>{p}</li>)}</ul>
            )}
            {isOwner && <button type="button" className={s.btnGhost} disabled={busy} onClick={runMaintenance}>Run checks now</button>}
          </section>

          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginBottom: 20 }}>
            <Stat label="Live" value={data.counts.live} />
            <Stat label="Setting up" value={data.counts.pending} />
            <Stat label="Errors" value={data.counts.errors} warn />
            <Stat label="Offline" value={data.counts.disabled} warn />
            <Stat label="Paying" value={data.counts.paying} />
            <Stat label="Past due" value={data.counts.past_due} warn />
            <Stat label="Complimentary" value={data.counts.complimentary} />
            <Stat label="Needs review" value={data.counts.needs_review} warn />
          </div>

          {selected ? (
            <>
              <button type="button" className={s.btnGhost} onClick={() => { setSelected(null); load(); }}>← All businesses</button>
              <TenantDetail tenantId={selected} isOwner={isOwner} onChanged={load} />
            </>
          ) : (
            <div className={s.tableWrap}>
              <form onSubmit={e => { e.preventDefault(); setSearch(searchInput.trim()); }} style={{ display: 'flex', gap: 8, padding: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                <input aria-label="Search businesses" placeholder="Search business name or handle" style={{ ...input, width: 280, maxWidth: '100%' }} value={searchInput} onChange={e => setSearchInput(e.target.value)} />
                <button type="submit" className={s.btnGhost}>Search</button>
                <button type="button" className={s.btnGhost} onClick={() => { setSearchInput(''); setSearch(''); }}>Clear</button>
              </form>
              <p style={{ padding: '0 12px', color: 'var(--pc-muted)' }}>Select an active business to grant complimentary access or manage an existing custom domain.</p>
              <table className={s.table}>
                <thead><tr><th>Business</th><th>Domain</th><th>Domain status</th><th>Add-on</th><th>Paid through</th><th /></tr></thead>
                <tbody>
                  {data.tenants.map(row => (
                    <tr key={row.tenant_id} className={s.tableRow} onClick={() => setSelected(row.tenant_id)}>
                      <td>{row.tenant_name} <span className={s.table__slug}>/{row.slug}</span></td>
                      <td>{row.hostname || '—'}</td>
                      <td><Pill value={row.domain_status} />{row.suspended_by_platform && <span className={`${s.badge} ${s['badge--danger']}`}> suspended</span>}</td>
                      <td><Pill value={row.addon_status} />{row.needs_review && <span className={`${s.badge} ${s['badge--danger']}`}> review</span>}</td>
                      <td>{when(row.paid_through || row.comp_until)}</td>
                      <td><button type="button" className={s.rowBtn} onClick={e => { e.stopPropagation(); setSelected(row.tenant_id); }}>Open</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {!data.tenants.length && <p style={{ padding: 16 }}>No matching businesses found.</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}
