import drafts from './whatsappTemplateDrafts.json';
import s from './WhatsAppTemplateDrafts.module.css';

const statuses = {
  in_review: 'Awaiting WhatsApp approval',
  retrying: 'Waiting for Twilio',
  rejected: 'Approval needs attention',
  overridden: 'Using manually selected template'
};

export default function WhatsAppTemplateDrafts({ activeIds, refresh }) {
  return (
    <details>
      <summary>WhatsApp template previews and approval status</summary>
      {Object.entries(drafts).map(([key, { label, body, samples }]) => {
        const name = `icss_${key}_v3`;
        const entry = refresh?.[key];
        const active = entry?.status === 'active';
        const status = active
          ? (activeIds[key] === entry.sid ? 'Active in ICSS Bookings' : statuses.overridden)
          : statuses[entry?.status] || 'Awaiting submission';
        const preview = body.split('*').map((part, index) => {
          const text = part.replace(/\{\{(\d+)\}\}/g, (_, number) => samples[Number(number) - 1]);
          return index % 2 ? <strong key={index}>{text}</strong> : text;
        });
        return (
          <details key={key} className={s.template}>
            <summary>{label} <span className={s.status}>{status}</span></summary>
            <div className={s.chatPreview}>
              <div className={s.message}>{preview}</div>
            </div>
            {entry?.reason && <p>{entry.reason}</p>}
            <details className={s.fields}>
              <summary>Twilio template text and sample values</summary>
              <p><code>{name}</code></p>
              <label>Template body <textarea readOnly value={body} rows={8} /></label>
              <ol aria-label="Sample variable values">{samples.map((sample, index) => <li key={index}>{sample}</li>)}</ol>
            </details>
          </details>
        );
      })}
    </details>
  );
}
