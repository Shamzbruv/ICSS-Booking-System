// Keep previously shared homepage sections reachable after moving them to guides.
function openLegacyGuide() {
  if (location.pathname !== '/') return;
  const sections = {
    features: ['product-updates', 'features', 'everything', 'newsletters', 'return-visits', 'patient-workspace', 'featured-templates'],
    templates: ['your-space', 'showcase'],
    shop: ['online-shop'],
    jamaica: ['made-in-jamaica', 'a-day'],
  };
  for (const [guide, ids] of Object.entries(sections)) {
    if (ids.includes(location.hash.slice(1))) location.replace('/guides/' + guide + location.search + location.hash);
  }
}
openLegacyGuide();
window.addEventListener('hashchange', openLegacyGuide);

const toggle = document.querySelector('.menu-toggle');
const nav = document.getElementById('primaryNav');
function closeMenu() { nav.classList.remove('is-open'); toggle.setAttribute('aria-expanded', 'false'); toggle.setAttribute('aria-label', 'Open navigation'); }
toggle.addEventListener('click', () => { const open = nav.classList.toggle('is-open'); toggle.setAttribute('aria-expanded', String(open)); toggle.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation'); });
nav.addEventListener('click', event => { if (event.target.closest('a')) closeMenu(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && nav.classList.contains('is-open')) { closeMenu(); toggle.focus(); } });
document.addEventListener('click', event => { if (!event.target.closest('.navigation')) closeMenu(); });
window.matchMedia('(min-width: 801px)').addEventListener('change', closeMenu);
document.getElementById('year').textContent = new Date().getFullYear();

// ── "See your space" live website preview ────────────────────────────────────
(function initSpacePreview() {
  const frame = document.getElementById('spaceFrame');
  if (!frame) return;
  const scaler = document.getElementById('spaceScaler');
  const wrap = document.getElementById('spaceFrameWrap');
  const nameInput = document.getElementById('spaceName');
  const template = document.getElementById('spaceTemplate');
  const playground = document.getElementById('spacePlayground');
  const urlLabel = document.getElementById('spaceUrl');
  const widths = { desktop: 1280, tablet: 820, phone: 390 };
  const state = { name: '', color: '', page: '', device: 'desktop', shop: false };
  const shopToggle = document.getElementById('spaceShop');
  const shopTab = document.getElementById('spaceShopTab');
  let timer = 0;

  const slugify = (text) => (text || 'your-business').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'your-business';

  function layout() {
    const width = widths[state.device];
    const available = scaler.clientWidth;
    const scale = Math.min(1, available / width);
    frame.style.width = `${width}px`;
    frame.style.height = `${scaler.clientHeight / scale}px`;
    frame.style.transform = `scale(${scale})`;
  }

  function query() {
    const params = new URLSearchParams();
    if (state.name) params.set('name', state.name);
    if (state.color) params.set('primary', state.color);
    if (state.shop) params.set('shop', '1');
    return params.toString();
  }

  function update() {
    const q = query();
    frame.src = `/demo/${template.value}${state.page ? `/${state.page}` : ''}${q ? `?${q}` : ''}`;
    const pg = new URLSearchParams({ theme: template.value });
    if (state.name) pg.set('name', state.name);
    if (state.color) pg.set('primary', state.color);
    playground.href = `/playground?${pg}`;
    urlLabel.textContent = `icssbookings.com/${slugify(state.name)}${state.page ? `/${state.page}` : ''}`;
  }

  function choose(groupId, attr, key, onChange) {
    document.getElementById(groupId).addEventListener('click', (event) => {
      const button = event.target.closest(`button[data-${attr}]`);
      if (!button) return;
      document.querySelectorAll(`#${groupId} button`).forEach((b) => b.classList.toggle('is-active', b === button));
      state[key] = button.dataset[attr];
      onChange();
    });
  }

  nameInput.addEventListener('input', () => { state.name = nameInput.value.trim(); clearTimeout(timer); timer = setTimeout(update, 450); });
  template.addEventListener('change', update);
  choose('spaceSwatches', 'color', 'color', update);
  choose('spacePages', 'page', 'page', update);
  choose('spaceDevices', 'device', 'device', () => { wrap.dataset.device = state.device; requestAnimationFrame(layout); setTimeout(layout, 320); });
  document.getElementById('spaceCustomColor').addEventListener('input', (event) => {
    document.querySelectorAll('#spaceSwatches button').forEach((b) => b.classList.remove('is-active'));
    state.color = event.target.value;
    clearTimeout(timer); timer = setTimeout(update, 250);
  });
  shopToggle?.addEventListener('change', () => {
    state.shop = shopToggle.checked;
    shopTab.hidden = !state.shop;
    const target = state.shop ? 'shop' : (state.page === 'shop' ? '' : state.page);
    state.page = target;
    document.querySelectorAll('#spacePages button').forEach((b) => b.classList.toggle('is-active', b.dataset.page === target));
    update();
  });
  document.getElementById('spaceControls').addEventListener('submit', (event) => event.preventDefault());
  new ResizeObserver(layout).observe(scaler);
  layout();
})();

// ── "Everything included" tabs (keyboard accessible) ─────────────────────────
(function initFeatureTour() {
  const root = document.querySelector('[data-tour-tabs]');
  if (!root) return;
  const tabs = [...root.querySelectorAll('[role="tab"]')];
  const select = (tab, focus) => {
    tabs.forEach((t) => {
      const active = t === tab;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
      document.getElementById(t.getAttribute('aria-controls')).hidden = !active;
    });
    if (focus) tab.focus();
    tab.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => select(tab));
    tab.addEventListener('keydown', (e) => {
      const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length], true);
    });
  });
})();

// ── Phone call-to-action bar appears once the hero is out of view ────────────
(function initMobileCta() {
  const bar = document.getElementById('mobileCta');
  const hero = document.querySelector('.hero');
  const closing = document.querySelector('.closing');
  if (!bar || !hero || !('IntersectionObserver' in window)) return;
  let heroVisible = true;
  let closingVisible = false;
  const update = () => {
    const show = !heroVisible && !closingVisible;
    bar.classList.toggle('is-visible', show);
    bar.setAttribute('aria-hidden', String(!show));
    bar.querySelector('a').tabIndex = show ? 0 : -1;
  };
  new IntersectionObserver(([entry]) => { heroVisible = entry.isIntersecting; update(); }).observe(hero);
  if (closing) new IntersectionObserver(([entry]) => { closingVisible = entry.isIntersecting; update(); }).observe(closing);
})();

// ── Online shop: screenshot walkthrough, template preview links ──────────────
(function initShopShowcase() {
  const gallery = document.querySelector('[data-shop-gallery]');
  if (gallery) {
    const shots = [
      ['storefront.jpg', 'desktop', 'blush-braids/shop', 'Your Shop page sits in your website menu next to Home, About and Gallery, with a cart button that follows customers from page to page.', 'A salon’s shop page with categories, search and products such as hair bundles and edge control, with sale and low-stock badges.'],
      ['product.jpg', 'desktop', 'blush-braids/shop', 'Customers choose an option, like the bundle length, and see its price and availability straight away. Sold-out options can’t be picked.', 'A product window showing a hair bundle with 18, 22 and 26 inch length options, quantity and an Add to cart button.'],
      ['checkout.jpg', 'desktop', 'blush-braids/shop', 'Checkout only shows the delivery options you switched on, at your prices. Knutsford Express asks which office they’ll collect from.', 'Checkout with delivery choices: Knutsford Express, bearer, ZipMail, local delivery, Jamaica Post and DHL or FedEx, each with its own price.'],
      ['checkout-pay.jpg', 'desktop', 'blush-braids/shop', 'Payment methods match the delivery choice: cash on pickup only for pickups, cash on delivery only for deliveries. Lynk shows your handle and asks for the screenshot.', 'Checkout payment step with Lynk selected, showing the handle to send to and a button to upload the payment screenshot.'],
      ['admin-orders.jpg', 'admin', 'icssbookings.com/admin/shop', 'Your dashboard shows what needs doing first: orders to fulfil, payments to verify, sales today and this month, and stock running low.', 'The ICSS Bookings dashboard Shop page with order counts and a list of orders.'],
      ['admin-order.jpg', 'admin', 'icssbookings.com/admin/shop', 'Each order shows the customer, where it’s going, the items and the payment. One button moves it to the next step and emails the customer.', 'An order sent by Knutsford Express with waybill number KE-48213 and a Delivered, complete button.'],
      ['phone-tracking.jpg', 'phone', 'blush-braids/order', 'Customers follow their order on their phone, from placed to delivered, with the waybill number and every update.', 'A phone showing an order tracking page with progress steps and the Knutsford Express collection office and waybill number.']
    ];
    const tabs = [...gallery.querySelectorAll('[data-shot]')];
    const frame = document.getElementById('shopShotFrame');
    const image = document.getElementById('shopShotImage');
    const caption = document.getElementById('shopShotCaption');
    const url = document.getElementById('shopShotUrl');
    // Warm the cache so switching steps feels instant.
    const warm = () => shots.forEach(([file]) => { const img = new Image(); img.src = `/images/shop/${file}`; });
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { warm(); io.disconnect(); } }, { rootMargin: '400px' });
      io.observe(gallery);
    }
    function show(index, focus) {
      const [file, kind, path, text, alt] = shots[index];
      tabs.forEach((tab, i) => { const on = i === index; tab.classList.toggle('is-active', on); tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1; });
      frame.dataset.kind = kind;
      image.src = `/images/shop/${file}`;
      image.alt = alt;
      image.width = kind === 'phone' ? 390 : kind === 'admin' ? 1360 : 1280;
      image.height = kind === 'phone' ? 844 : kind === 'admin' ? 860 : 800;
      url.textContent = path.startsWith('icssbookings') ? path : `icssbookings.com/${path}`;
      caption.textContent = text;
      if (focus) tabs[index].focus();
    }
    tabs.forEach((tab, i) => {
      tab.addEventListener('click', () => show(i));
      tab.addEventListener('keydown', (event) => {
        const delta = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
        if (!delta) return;
        event.preventDefault();
        show((i + delta + tabs.length) % tabs.length, true);
      });
    });
  }

  // "Preview the shop in any template"
  const select = document.getElementById('shopTryTemplate');
  const source = document.getElementById('spaceTemplate');
  const link = document.getElementById('shopTryLink');
  if (select && link) {
    if (source) select.innerHTML = source.innerHTML;
    select.value = 'hairdresser';
    const sync = () => { link.href = `/demo/${encodeURIComponent(select.value)}/shop?shop=1`; };
    select.addEventListener('change', sync);
    document.getElementById('shopTryForm').addEventListener('submit', (event) => event.preventDefault());
    sync();
  }
})();

// Display the current readiness of the single Professional checkout without exposing plan IDs.
(() => {
  const notices = document.querySelectorAll('[data-professional-availability]');
  if (!notices.length) return;
  fetch('/api/v1/payments/paypal/signup-availability', {cache:'no-store'})
    .then(r => { if (!r.ok) throw new Error('Availability unavailable'); return r.json(); })
    .then(({professional}) => { for (const notice of notices) notice.hidden = professional === true; })
    .catch(() => {});
})();
