import { useState } from 'react';
import s from './BookingIntake.module.css';

const PHOTO_LIMIT = 3 * 1024 * 1024;

async function fileData(file) {
  if (!['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 15 * 1024 * 1024) throw new Error('Choose a JPG, PNG or WebP photo under 15 MB.');
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { name: file.name, data: canvas.toDataURL('image/jpeg', 0.76) };
  } finally { bitmap.close(); }
}

export async function prepareIntake(form, answers) {
  if (!form) return undefined;
  const prepared = {};
  for (const f of form.fields) {
    const value = answers[f.id];
    const empty = value == null || value === '' || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
    if (empty) {
      if (f.required) throw new Error('Please answer: ' + f.label);
      continue;
    }
    if (f.type === 'photos') {
      if (value.length > 3) throw new Error('Select up to three photos.');
      prepared[f.id] = await Promise.all(value.map(fileData));
      if (prepared[f.id].reduce((n,p) => n + Math.ceil(p.data.split(',')[1].length * 0.75), 0) > PHOTO_LIMIT) {
        throw new Error('Your photos are too large. Choose smaller images.');
      }
    } else prepared[f.id] = value;
  }
  return { version: form.version, answers: prepared };
}

function PhotoInput({ value, onChange, inputId }) {
  const [error, setError] = useState('');
  return <div>
    <input id={inputId} type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={event => {
      const incoming = Array.from(event.target.files || []);
      event.target.value = '';
      if (value.length + incoming.length > 3) return setError('Choose up to 3 photos.');
      if (incoming.some(file => !['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 15 * 1024 * 1024)) return setError('Use JPG, PNG or WebP under 15 MB each.');
      setError('');
      onChange([...value, ...incoming]);
    }} />
    {value.length > 0 && <ul className={s.files}>{value.map((file,index) => <li key={index}>
      <span>{file.name}</span><button type="button" onClick={() => onChange(value.filter((_,i) => i !== index))}>Remove</button>
    </li>)}</ul>}
    <small>Up to 3 images. Photos are resized before uploading and shared only with the business.</small>
    {error && <p role="alert" className={s.error}>{error}</p>}
  </div>;
}

export default function BookingIntake({ form, answers, update }) {
  return <section className={s.section} aria-label={form.title}>
    <div className={s.head}><h3>{form.title}</h3>{form.description && <p>{form.description}</p>}</div>
    {form.fields.map((f,index) => {
      const v = answers[f.id];
      const id = 'intake-' + f.id;
      const group = ['single','multiple','yesno'].includes(f.type);
      const title = <>{f.label}{f.required && <span aria-hidden="true"> *</span>}</>;
      if (group) {
        const choices = f.type === 'yesno' ? ['Yes','No'] : f.options;
        return <fieldset key={f.id} className={s.question}>
          <legend>{title}</legend>{f.help && <small>{f.help}</small>}
          <div className={s.choices}>{choices.map((option,i) => <label key={i} className={s.choice}>
            <input type={f.type === 'multiple' ? 'checkbox' : 'radio'} name={'intake-choice-' + index}
              checked={f.type === 'multiple' ? (v || []).includes(option) : v === option}
              required={f.type !== 'multiple' && f.required}
              onChange={event => update(f.id, f.type === 'multiple' ? (event.target.checked ? [...(v || []),option] : (v || []).filter(x=>x !== option)) : option)} />
            <span>{option}</span>
          </label>)}</div>
        </fieldset>;
      }
      return <div className={s.question} key={f.id}>
        <label htmlFor={id}>{title}</label>{f.help && <small>{f.help}</small>}
        {f.type === 'photos' ? <PhotoInput inputId={id} value={v || []} onChange={value => update(f.id,value)} />
          : f.type === 'long' ? <textarea id={id} rows={3} maxLength={2000} required={f.required} value={v || ''} onChange={event=>update(f.id,event.target.value)} />
          : <input id={id} type={f.type === 'short' ? 'text' : f.type} step={f.type === 'number' ? 'any' : undefined} maxLength={f.type === 'short' ? 300 : undefined}
              required={f.required} value={v || ''} onChange={event=>update(f.id,event.target.value)} />}
      </div>;
    })}
    <p className={s.privacy}>Your answers are saved with your appointment for the business to review. Do not include passwords, payment card details, or medical records.</p>
  </section>;
}
