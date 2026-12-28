const rooms = [
  { name: 'Kitchens', description: 'Request attention for counters, sinks and the floor where you cook and prep.', image: 'kitchen.webp', alt: 'Sunlit kitchen with a clean sink and light wood counter' },
  { name: 'Bathrooms', description: 'Point out sinks, mirrors or surfaces that need extra attention.', image: 'bathroom.webp', alt: 'Clean bathroom sink with a sage tiled backsplash' },
  { name: 'Bedrooms', description: 'Share the room count and whether to focus on floors or accessible surfaces.', image: 'bedroom.webp', alt: 'Neatly made bed in a bright bedroom' },
  { name: 'Living areas', description: 'Ask about floors and everyday surfaces where people gather.', image: 'living.webp', alt: 'Tidy living area with a sofa and a woven basket' }
];
const service = 'General Cleaning';
const statuses = ['New', 'Contacted', 'Confirmed', 'Completed'];
const storageKey = 'icss-bookings-empress-preview-v1';
const motionKey = 'icss-bookings-empress-reduce-motion';
const $ = id => document.getElementById(id);
const dateLabel = new Intl.DateTimeFormat('en-JM', {
  timeZone: 'America/Jamaica', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function setError(id, message = '') {
  const field = $(id);
  field.textContent = message;
  field.hidden = !message;
}

function formatDate(value) {
  return dateLabel.format(new Date(value + 'T12:00:00-05:00'));
}

function readRequests() {
  const requests = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (!Array.isArray(requests)) throw new Error('Invalid demo data');
  return requests;
}

function saveRequests(requests) {
  localStorage.setItem(storageKey, JSON.stringify(requests));
}

function propertyRows(request) {
  return [
    ['Property type', request.property], ['Size or rooms', request.size],
    ['Parish or area', request.area], ['Areas', request.rooms.join(', ')],
    ['Special instructions', request.notes || 'None added', true]
  ];
}

function visitRows(request) {
  return [
    ['Preferred date', formatDate(request.date)], ['Time window', request.time],
    ...(request.secondDate ? [['Second choice', formatDate(request.secondDate) + ' · ' + request.secondTime, true]] : [])
  ];
}

function renderRows(container, rows) {
  container.replaceChildren(...rows.map(([label, value, fullWidth]) => {
    const row = element('div', '', fullWidth ? 'full' : '');
    row.append(element('dt', label), element('dd', value));
    return row;
  }));
}

const systemMotion = matchMedia('(prefers-reduced-motion: reduce)');
const motionToggle = $('motion-toggle');
let reduceMotion = false;
try {
  reduceMotion = localStorage.getItem(motionKey) === 'true';
} catch {
  // The control also works without browser storage.
}
function applyMotionPreference() {
  document.documentElement.classList.toggle('reduce-motion', reduceMotion || systemMotion.matches);
  motionToggle.setAttribute('aria-pressed', String(reduceMotion || systemMotion.matches));
  motionToggle.hidden = systemMotion.matches;
}
motionToggle.addEventListener('click', () => {
  reduceMotion = !reduceMotion;
  applyMotionPreference();
  try { localStorage.setItem(motionKey, String(reduceMotion)); } catch { /* The current page still honours the preference. */ }
});
systemMotion.addEventListener('change', applyMotionPreference);
applyMotionPreference();

if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      entry.target.classList.add('shown');
      observer.unobserve(entry.target);
    }
  }, { threshold: 0.12 });
  document.body.classList.add('motion');
  for (const target of document.querySelectorAll('[data-reveal]')) observer.observe(target);
  document.addEventListener('focusin', event => event.target.closest('[data-reveal]')?.classList.add('shown'));
}

function focusSection(target) {
  target.focus({ preventScroll: true });
  const bounds = target.getBoundingClientRect();
  if (bounds.top < 8 || bounds.bottom > window.innerHeight) {
    target.scrollIntoView({ block: 'start', behavior: 'instant' });
  }
}

export { rooms, service, statuses, storageKey, $, element, setError, formatDate, readRequests, saveRequests, propertyRows, visitRows, renderRows, focusSection };
