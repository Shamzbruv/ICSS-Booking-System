/**
 * "Your website" editor for businesses with a custom-designed home page (server/services/customSites.js).
 *
 * The preview is the real, live page (/<slug>?builder=1). Edits are sent into it with postMessage, so
 * the business sees exactly what customers will see. Clicking a heading, paragraph or photo in the
 * preview opens that field. Changes autosave as a draft; Publish makes them live; Discard goes back.
 */
(function () {
    'use strict';

    function h(tag, attrs = {}, ...children) {
        const node = document.createElement(tag);
        Object.entries(attrs).forEach(([key, value]) => {
            if (value === undefined || value === null || value === false) return;
            if (key === 'text') node.textContent = value;
            else if (key === 'class') node.className = value;
            else if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value);
            else node.setAttribute(key, value === true ? '' : value);
        });
        children.flat().filter((child) => child !== null && child !== undefined && child !== false).forEach((child) => node.append(child));
        return node;
    }

    const HINTS = {
        title: 'Press Enter for a new line. Put *stars* around words to highlight them.',
        textarea: 'Press Enter for a new line.'
    };

    class CustomSiteEditor {
        constructor({ root, slug, apiFetch, getToken, onOpenTemplateBuilder }) {
            this.root = root;
            this.slug = slug;
            this.apiFetch = apiFetch;
            this.getToken = getToken;
            this.onOpenTemplateBuilder = onOpenTemplateBuilder;
            this.base = `/api/v1/tenants/${encodeURIComponent(slug)}/custom-site`;
            this.values = {};
            this.fields = new Map();
            this.inputs = new Map();
            this.saveTimer = null;
            this.saving = false;
            this.frameReady = false;
            this.render();
            window.addEventListener('message', (event) => this.onMessage(event));
            window.addEventListener('beforeunload', (event) => {
                if (this.saveTimer) { this.flush(); event.preventDefault(); }
            });
            this.load();
        }

        // ── Layout ──────────────────────────────────────────────────────────────
        render() {
            this.status = h('span', { class: 'cse-status', 'data-state': 'loading', text: 'Loading your website…' });
            this.publishBtn = h('button', { type: 'button', class: 'btn btn-primary btn-sm', disabled: true, onClick: () => this.publish() }, 'Publish');
            this.discardBtn = h('button', { type: 'button', class: 'btn btn-secondary btn-sm', disabled: true, onClick: () => this.discard() }, 'Discard');
            const live = h('a', { class: 'btn btn-secondary btn-sm', href: `/${encodeURIComponent(this.slug)}`, target: '_blank', rel: 'noopener noreferrer' }, 'View live ↗');
            this.deviceButtons = [['desktop', '🖥️ Desktop'], ['phone', '📱 Phone']].map(([device, label]) =>
                h('button', { type: 'button', 'data-device': device, 'aria-pressed': device === 'desktop' ? 'true' : 'false', onClick: () => this.setDevice(device) }, label));
            this.mobileButtons = [['edit', '✏️ Edit'], ['preview', '👁 Preview']].map(([view, label]) =>
                h('button', { type: 'button', 'data-mobile-view': view, 'aria-pressed': view === 'edit' ? 'true' : 'false', onClick: () => this.setMobileView(view) }, label));

            this.sectionsEl = h('div', { class: 'cse-sections' });
            this.panel = h('aside', { class: 'cse-panel', 'aria-label': 'Edit your website' },
                h('div', { class: 'cse-callout' },
                    h('strong', { text: 'This is your real website.' }),
                    h('p', { text: 'Click any heading, text or photo in the preview to change it, or open a section below. Changes save as a draft and go live when you press Publish.' })),
                this.sectionsEl,
                h('div', { class: 'cse-more' },
                    h('strong', { text: 'Booking page & Google listing' }),
                    h('p', { text: 'Your logo, booking page photos and how you appear on Google are set in the booking page settings.' }),
                    h('button', { type: 'button', class: 'btn btn-secondary btn-sm', onClick: () => this.onOpenTemplateBuilder?.() }, 'Open booking page settings')));

            this.frame = h('iframe', { class: 'cse-frame', title: 'Your website preview', src: `/${encodeURIComponent(this.slug)}?builder=1` });
            this.frameWrap = h('div', { class: 'cse-frame-wrap', 'data-device': 'desktop' }, this.frame);
            this.preview = h('section', { class: 'cse-preview', 'aria-label': 'Preview' },
                h('div', { class: 'cse-devices', role: 'group', 'aria-label': 'Preview size' }, this.deviceButtons),
                this.frameWrap,
                h('p', { class: 'cse-tip', text: 'Tip: click anything with a dashed outline to edit it.' }));

            this.root.replaceChildren(h('div', { class: 'cse', 'data-mobile-view': 'edit' },
                h('div', { class: 'cse-bar' },
                    this.status,
                    h('div', { class: 'cse-actions' }, live, this.discardBtn, this.publishBtn)),
                h('div', { class: 'cse-mobile-switch', role: 'group', 'aria-label': 'Edit or preview' }, this.mobileButtons),
                h('div', { class: 'cse-body' }, this.panel, this.preview)));
            this.shell = this.root.firstChild;
        }

        setDevice(device) {
            this.frameWrap.dataset.device = device;
            this.deviceButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.device === device)));
        }

        setMobileView(view) {
            this.shell.dataset.mobileView = view;
            this.mobileButtons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mobileView === view)));
        }

        // ── Data ────────────────────────────────────────────────────────────────
        async load() {
            try {
                const state = await this.apiFetch(this.base);
                this.applyState(state, true);
            } catch (err) {
                this.setStatus('error', err.message || 'Could not load your website.');
            }
        }

        applyState(state, rebuild) {
            this.sections = state.sections || [];
            this.published = state.published || {};
            const saved = state.draft || state.published || {};
            this.values = {};
            this.fields.clear();
            this.sections.forEach((section) => section.fields.forEach((field) => {
                this.fields.set(field.key, field);
                this.values[field.key] = saved[field.key] ?? field.default ?? '';
            }));
            if (rebuild) this.renderSections();
            else this.refreshInputs();
            this.hasDraft = Boolean(state.has_unpublished_changes);
            this.setStatus(this.hasDraft ? 'draft' : 'live');
            this.sendToFrame();
        }

        setStatus(state, text) {
            const labels = { live: 'Live · all changes published', draft: 'Draft saved · not live yet', saving: 'Saving draft…', error: text || 'Could not save', loading: 'Loading your website…' };
            this.status.dataset.state = state;
            this.status.textContent = text || labels[state];
            const busy = state === 'saving' || state === 'loading';
            this.publishBtn.disabled = busy || state === 'live';
            this.discardBtn.disabled = busy || state === 'live';
        }

        renderSections() {
            this.inputs.clear();
            this.sectionsEl.replaceChildren(...this.sections.map((section, index) => {
                const details = h('details', { class: 'cse-section', open: index === 0 },
                    h('summary', { text: section.title }),
                    h('div', { class: 'cse-fields' }, section.fields.map((field) => this.renderField(field))));
                details.addEventListener('toggle', () => {
                    if (details.open) this.showInFrame(section.fields[0].key);
                });
                return details;
            }));
        }

        renderField(field) {
            const id = `cse-${field.key.replace(/[^a-z0-9]/gi, '-')}`;
            const wrap = h('div', { class: 'cse-field', 'data-key': field.key });
            const value = this.values[field.key];

            if (field.type === 'photo' || field.type === 'logo') {
                const isLogo = field.type === 'logo';
                const img = h('img', { class: isLogo ? 'cse-photo cse-logo' : 'cse-photo', alt: '', src: value || field.default, hidden: isLogo && !value });
                const empty = isLogo ? h('div', { class: 'cse-logo-empty', hidden: Boolean(value), text: 'No logo yet. The ↗ mark is shown instead.' }) : null;
                const file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', class: 'sr-only', id });
                const progress = h('small', { class: 'cse-help', text: isLogo ? 'PNG with a transparent background works best. It also becomes the small icon in the browser tab and on phone home screens.' : '' });
                const reset = isLogo
                    ? h('button', { type: 'button', class: 'btn btn-secondary btn-sm', hidden: !value, onClick: () => this.change(field.key, '') }, 'Remove logo')
                    : h('button', { type: 'button', class: 'btn btn-secondary btn-sm', hidden: value === field.default, onClick: () => this.change(field.key, field.default) }, 'Use original photo');
                file.addEventListener('change', async () => {
                    const chosen = file.files[0];
                    file.value = '';
                    if (!chosen) return;
                    try {
                        const hint = progress.textContent;
                        progress.textContent = 'Uploading…';
                        const url = await this.uploadPhoto(chosen, (pct) => { progress.textContent = `Uploading… ${pct}%`; }, { logo: isLogo });
                        progress.textContent = isLogo ? hint : '';
                        this.change(field.key, url);
                    } catch (err) {
                        progress.textContent = err.message || 'Upload failed. Please try again.';
                    }
                });
                this.inputs.set(field.key, { img, empty, reset, focus: () => file.focus() });
                const pick = isLogo ? (value ? '🖼️ Replace logo' : '🖼️ Upload logo') : '📷 Replace photo';
                wrap.append(h('span', { class: 'cse-label', text: field.label }), img, empty,
                    h('div', { class: 'cse-photo-actions' }, h('label', { class: 'btn btn-primary btn-sm', for: id }, pick), file, reset),
                    progress);
                return wrap;
            }

            if (field.type === 'toggle') {
                const box = h('input', { type: 'checkbox', id, checked: value !== 'off' });
                box.addEventListener('change', () => this.change(field.key, box.checked ? 'on' : 'off'));
                this.inputs.set(field.key, { input: box, focus: () => box.focus() });
                wrap.append(h('label', { class: 'cse-toggle', for: id }, box, h('span', { text: field.label })));
                return wrap;
            }

            const multiline = field.type === 'title' || field.type === 'textarea';
            const input = multiline
                ? h('textarea', { id, class: 'form-control', rows: field.type === 'title' ? 2 : 4, maxlength: field.max || undefined })
                : h('input', { id, class: 'form-control', type: field.type === 'email' ? 'email' : field.type === 'phone' ? 'tel' : 'text', maxlength: field.max || undefined, placeholder: field.type === 'phone' ? '+1 876 555 0100' : field.type === 'email' ? 'you@example.com' : undefined });
            input.value = value;
            const count = field.max ? h('small', { class: 'cse-count' }) : null;
            const updateCount = () => { if (count) count.textContent = `${input.value.length} / ${field.max}`; };
            updateCount();
            input.addEventListener('input', () => { updateCount(); this.change(field.key, input.value); });
            input.addEventListener('focus', () => this.showInFrame(field.key));
            this.inputs.set(field.key, { input, updateCount, focus: () => input.focus() });
            const changed = value !== field.default && field.type !== 'phone' && field.type !== 'email';
            const reset = h('button', { type: 'button', class: 'cse-reset', hidden: !changed, onClick: () => { this.change(field.key, field.default); this.refreshInputs(); } }, 'Undo my change');
            this.inputs.get(field.key).reset = reset;
            wrap.append(
                h('div', { class: 'cse-label-row' }, h('label', { class: 'cse-label', for: id, text: field.label }), reset),
                input,
                h('div', { class: 'cse-label-row' }, h('small', { class: 'cse-help', text: HINTS[field.type] || '' }), count));
            return wrap;
        }

        refreshInputs() {
            this.inputs.forEach((entry, key) => {
                const field = this.fields.get(key);
                const value = this.values[key];
                if (entry.img) {
                    this.showPicture(field, entry, value);
                } else if (entry.input?.type === 'checkbox') {
                    entry.input.checked = value !== 'off';
                } else if (entry.input) {
                    if (entry.input.value !== value) entry.input.value = value;
                    entry.updateCount?.();
                    if (entry.reset) entry.reset.hidden = value === field.default || field.type === 'phone' || field.type === 'email';
                }
            });
        }

        showPicture(field, entry, value) {
            if (field.type === 'logo') {
                entry.img.hidden = !value;
                if (value) entry.img.src = value;
                entry.empty.hidden = Boolean(value);
                entry.reset.hidden = !value;
                const pick = entry.reset.parentElement?.querySelector('label');
                if (pick) pick.textContent = value ? '🖼️ Replace logo' : '🖼️ Upload logo';
                return;
            }
            entry.img.src = value || field.default;
            entry.reset.hidden = !value || value === field.default;
        }

        change(key, value) {
            this.values[key] = value;
            const entry = this.inputs.get(key);
            const field = this.fields.get(key);
            if (entry?.img) this.showPicture(field, entry, value);
            if (entry?.reset && !entry.img) entry.reset.hidden = value === field.default || field.type === 'phone' || field.type === 'email';
            this.sendToFrame();
            this.setStatus('saving');
            clearTimeout(this.saveTimer);
            this.saveTimer = setTimeout(() => this.flush(), 800);
        }

        async flush() {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            if (this.saving) { this.saveTimer = setTimeout(() => this.flush(), 400); return; }
            this.saving = true;
            try {
                const state = await this.apiFetch(`${this.base}/draft`, { method: 'PUT', body: { values: this.values } });
                this.hasDraft = Boolean(state.has_unpublished_changes);
                if (!this.saveTimer) this.setStatus(this.hasDraft ? 'draft' : 'live');
            } catch (err) {
                this.setStatus('error', err.message || 'Could not save your draft.');
            } finally {
                this.saving = false;
            }
        }

        async publish() {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            this.setStatus('saving', 'Publishing…');
            try {
                const state = await this.apiFetch(`${this.base}/publish`, { method: 'POST', body: { values: this.values } });
                this.applyState(state, false);
                if (typeof showToast === 'function') showToast('Your website is live.', 'success');
            } catch (err) {
                this.setStatus('error', err.message || 'Could not publish.');
                if (typeof showToast === 'function') showToast(err.message || 'Could not publish.', 'error');
            }
        }

        async discard() {
            if (!window.confirm('Throw away your unpublished changes and go back to the live version?')) return;
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
            try {
                const state = await this.apiFetch(`${this.base}/draft`, { method: 'DELETE' });
                this.applyState(state, false);
            } catch (err) {
                this.setStatus('error', err.message || 'Could not discard the draft.');
            }
        }

        // ── Photos ──────────────────────────────────────────────────────────────
        async shrink(file, { logo = false } = {}) {
            const bitmap = await createImageBitmap(file).catch(() => null);
            if (!bitmap) return { blob: file, width: undefined, height: undefined };
            const edge = logo ? 1000 : 2400;
            const scale = Math.min(1, edge / Math.max(bitmap.width, logo ? bitmap.height : 0));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(bitmap.width * scale);
            canvas.height = Math.round(bitmap.height * scale);
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            // Logos keep transparency (PNG/WebP); photos become compact JPEGs.
            const type = logo && file.type !== 'image/jpeg' ? 'image/png' : 'image/jpeg';
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.86));
            return { blob: blob || file, width: canvas.width, height: canvas.height };
        }

        async uploadPhoto(file, onProgress, options = {}) {
            if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error('Choose a JPG, PNG or WebP photo.');
            const { blob, width, height } = await this.shrink(file, options);
            return new Promise((resolve, reject) => {
                const xhr = new XMLHttpRequest();
                xhr.open('POST', `/api/v1/tenants/${encodeURIComponent(this.slug)}/media`);
                const token = this.getToken();
                if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
                xhr.setRequestHeader('X-Tenant-Slug', this.slug);
                xhr.setRequestHeader('Content-Type', blob.type || file.type);
                xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name || 'photo.jpg'));
                if (width) xhr.setRequestHeader('X-Media-Width', String(width));
                if (height) xhr.setRequestHeader('X-Media-Height', String(height));
                xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
                xhr.onload = () => {
                    let body = {};
                    try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
                    if (xhr.status >= 200 && xhr.status < 300 && body.media?.url) resolve(body.media.url);
                    else reject(new Error(body.error || 'Upload failed. Please try again.'));
                };
                xhr.onerror = () => reject(new Error('Upload failed. Check your connection and try again.'));
                xhr.send(blob);
            });
        }

        // ── Preview frame ───────────────────────────────────────────────────────
        sendToFrame() {
            if (!this.frameReady) return;
            // An emptied text box goes back to the page's own wording when saved; show that in the preview too.
            const values = {};
            Object.entries(this.values).forEach(([key, value]) => {
                const field = this.fields.get(key);
                values[key] = value === '' && field && !['phone', 'email', 'logo'].includes(field.type) ? field.default : value;
            });
            this.frame.contentWindow?.postMessage({ type: 'icss:custom-content', values }, window.location.origin);
        }

        showInFrame(key) {
            if (!this.frameReady) return;
            this.frame.contentWindow?.postMessage({ type: 'icss:custom-show', key }, window.location.origin);
        }

        onMessage(event) {
            if (event.origin !== window.location.origin || event.source !== this.frame.contentWindow) return;
            const message = event.data || {};
            if (message.type === 'icss:custom-ready') {
                this.frameReady = true;
                this.sendToFrame();
            } else if (message.type === 'icss:custom-focus' && this.fields.has(message.key)) {
                this.focusField(message.key);
            }
        }

        focusField(key) {
            const fieldEl = this.sectionsEl.querySelector(`.cse-field[data-key="${CSS.escape(key)}"]`);
            if (!fieldEl) return;
            this.setMobileView('edit');
            const section = fieldEl.closest('details');
            this.sectionsEl.querySelectorAll('details').forEach((d) => { if (d !== section) d.open = false; });
            section.open = true;
            fieldEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
            fieldEl.classList.remove('cse-flash');
            void fieldEl.offsetWidth;
            fieldEl.classList.add('cse-flash');
            setTimeout(() => this.inputs.get(key)?.focus(), 250);
        }
    }

    window.CustomSiteEditor = CustomSiteEditor;
}());
