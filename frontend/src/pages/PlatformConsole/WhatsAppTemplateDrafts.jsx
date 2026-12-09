import drafts from './whatsappTemplateDrafts.json';

export default function WhatsAppTemplateDrafts() {
  return (
    <details>
      <summary>Preview the refreshed WhatsApp templates</summary>
      <p>Create each replacement as a Text template in Twilio and submit it under Utility. Once approved, paste its new Content SID into the matching field above.</p>
      {Object.entries(drafts).map(([key, { body, samples }]) => {
        const name = `icss_${key}_v2`;
        const preview = body.split('*').map((part, index) => {
          const text = part.replace(/\{\{(\d+)\}\}/g, (_, number) => samples[Number(number) - 1]);
          return index % 2 ? <strong key={index}>{text}</strong> : text;
        });
        return (
          <details key={key} style={{ marginTop: 12 }}>
            <summary>{key.replaceAll('_', ' ')}</summary>
            <blockquote>{preview}</blockquote>
            <p><code>{name}</code></p>
            <label>Template body
              <textarea readOnly value={body} rows={4} style={{ width: '100%' }} />
            </label>
            <ol aria-label="Sample variable values">{samples.map((sample, index) => <li key={index}>{sample}</li>)}</ol>
          </details>
        );
      })}
    </details>
  );
}
