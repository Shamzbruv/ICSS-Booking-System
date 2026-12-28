const rooms = [
  { name: 'Kitchens', description: 'Counters, sinks and floors.', image: 'kitchen.webp', alt: 'Sunlit kitchen with a clean sink and light wood counter' },
  { name: 'Bathrooms', description: 'Sinks, mirrors and surfaces.', image: 'bathroom.webp', alt: 'Clean bathroom sink with a sage tiled backsplash' },
  { name: 'Bedrooms', description: 'Floors and accessible surfaces.', image: 'bedroom.webp', alt: 'Neatly made bed in a bright bedroom' },
  { name: 'Living areas', description: 'Floors and everyday surfaces.', image: 'living.webp', alt: 'Tidy living area with a sofa and a woven basket' }
];
const service = 'General Cleaning';
const statuses = ['New', 'Contacted', 'Confirmed', 'Completed'];
const windows = ['8:00 am – 11:00 am', '11:00 am – 2:00 pm', '2:00 pm – 5:00 pm'];
const storageKey = 'icss-bookings-empress-preview-v1';
const motionKey = 'icss-bookings-empress-reduce-motion';
const $ = id => document.getElementById(id);
const booking = $('booking');
const team = $('team');
const form = $('request-form');
const panels = [...form.querySelectorAll('[data-step]')];
const progress = [...$('progress').children];
const areaInputs = [];
const dateLabel = new Intl.DateTimeFormat('en-JM', {
  timeZone: 'America/Jamaica', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric'
});
let step = 0;
let latestRef = '';
let selectedRef = '';
let returnFocus;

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

for (const room of rooms) {
  const card = element('article', '', 'room');
  card.dataset.reveal = '';
  const photo = element('img');
  photo.src = new URL(room.image, import.meta.url).href;
  photo.alt = room.alt;
  photo.width = 550;
  photo.height = 550;
  photo.loading = 'lazy';
  photo.decoding = 'async';
  const copy = element('div', '', 'room-copy');
  copy.append(element('h3', room.name), element('p', room.description));
  card.append(photo, copy);
  $('room-grid').append(card);

  const label = element('label', '', 'check');
  const input = element('input');
  input.type = 'checkbox';
  input.value = room.name;
  areaInputs.push(input);
  label.append(input, element('span', room.name));
  $('room-choices').append(label);
}

function formatDate(value) {
  return dateLabel.format(new Date(value + 'T12:00:00-05:00'));
}

const jamaicaDay = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Jamaica', year: 'numeric', month: 'numeric', day: 'numeric'
}).formatToParts().map(({ type, value }) => [type, value]));

for (let offset = 1; offset <= 7; offset += 1) {
  const day = new Date(Date.UTC(Number(jamaicaDay.year), Number(jamaicaDay.month) - 1, Number(jamaicaDay.day) + offset));
  const value = day.toISOString().slice(0, 10);
  for (const id of ['date', 'second-date']) $(id).add(new Option(formatDate(value), value));
}
for (const windowLabel of windows) {
  for (const id of ['time', 'second-time']) $(id).add(new Option(windowLabel));
}
for (const status of statuses) $('status').add(new Option(status));

function readRequests() {
  const requests = JSON.parse(localStorage.getItem(storageKey) || '[]');
  if (!Array.isArray(requests)) throw new Error('Invalid demo data');
  return requests;
}

function saveRequests(requests) {
  localStorage.setItem(storageKey, JSON.stringify(requests));
}

function currentRequest() {
  return {
    service,
    property: $('property').value,
    size: $('size').value.trim(),
    area: $('area').value.trim(),
    rooms: areaInputs.filter(input => input.checked).map(input => input.value),
    notes: $('notes').value.trim(),
    date: $('date').value,
    time: $('time').value,
    secondDate: $('second-date').value,
    secondTime: $('second-time').value
  };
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

function showStep(next) {
  step = next;
  for (const [index, panel] of panels.entries()) {
    panel.hidden = index !== step;
    for (const field of panel.querySelectorAll('input, select, textarea')) field.disabled = panel.hidden;
  }
  progress.forEach((item, index) => {
    item.classList.toggle('done', index < step);
    if (index === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
  });
  if (step === 2) {
    const request = currentRequest();
    renderRows($('review-space'), propertyRows(request));
    renderRows($('review-date'), visitRows(request));
  }
  if (booking.open) focusDialog(booking, panels[step].querySelector('h3'));
}

function focusDialog(dialog, target) {
  dialog.scrollTop = 0;
  target.focus({ preventScroll: true });
}

function clearBooking() {
  form.reset();
  $('alternate').open = false;
  $('progress').hidden = false;
  $('success').hidden = true;
  form.hidden = false;
  for (const id of ['size', 'area']) $(id).setCustomValidity('');
  for (const id of ['room-error', 'date-error', 'save-error']) setError(id);
  showStep(0);
}

function openBooking(trigger) {
  if (!team.open) returnFocus = trigger;
  else team.close();
  if (!$('success').hidden) clearBooking();
  booking.showModal();
  showStep(step);
}

function chooseSample() {
  $('property').value = 'House';
  $('size').value = 'Two bedrooms';
  $('area').value = 'St. Andrew';
  $('notes').value = 'Please give the kitchen counters extra attention.';
  for (const input of areaInputs) input.checked = true;
  $('date').selectedIndex = 2;
  $('time').selectedIndex = 1;
  $('second-date').selectedIndex = 0;
  $('second-time').selectedIndex = 0;
  $('alternate').open = false;
  for (const id of ['size', 'area']) $(id).setCustomValidity('');
  setError('room-error');
  setError('date-error');
  showStep(1);
}

function validSpace() {
  for (const id of ['size', 'area']) {
    const input = $(id);
    if (input.value.trim()) continue;
    input.setCustomValidity('Please enter a sample ' + (id === 'size' ? 'size or room count.' : 'parish or general area.'));
    input.reportValidity();
    return false;
  }
  if (areaInputs.some(input => input.checked)) return true;
  setError('room-error', 'Choose at least one area.');
  areaInputs[0].focus();
  return false;
}

function validDate() {
  const primaryDate = $('date').value;
  const primaryTime = $('time').value;
  const alternateDate = $('second-date').value;
  const alternateTime = $('second-time').value;
  if (!alternateDate && !alternateTime) return true;
  if (alternateDate && alternateTime && (alternateDate !== primaryDate || alternateTime !== primaryTime)) return true;
  $('alternate').open = true;
  if (alternateDate && alternateTime) {
    setError('date-error', 'Choose a different date or time for your second choice.');
    $('second-time').focus();
  } else {
    setError('date-error', 'Choose both a date and time window for your second choice.');
    $(alternateDate ? 'second-time' : 'second-date').focus();
  }
  return false;
}

function submitRequest() {
  try {
    const requests = readRequests();
    const nextNumber = Math.max(100, ...requests.map(request => Number(request.ref.split('-')[1]))) + 1;
    latestRef = 'EMP-' + nextNumber;
    saveRequests([{ ...currentRequest(), ref: latestRef, status: 'New' }, ...requests]);
    $('new-ref').textContent = latestRef;
    form.hidden = true;
    $('progress').hidden = true;
    $('success').hidden = false;
    focusDialog(booking, $('success-title'));
  } catch {
    setError('save-error', 'This browser couldn’t save the sample request. Your form entries are still here.');
  }
}

function statusBadge(node, value) {
  node.textContent = value;
  node.dataset.status = value;
}

function renderTeam(ref = '') {
  setError('team-error');
  $('inbox').hidden = false;
  $('team-detail').hidden = true;
  $('empty').hidden = true;
  $('requests').replaceChildren();
  $('count').textContent = '';
  selectedRef = '';
  try {
    const requests = readRequests();
    const selected = requests.find(request => request.ref === ref);
    $('count').textContent = String(requests.length);
    if (selected) {
      selectedRef = selected.ref;
      $('team-ref').textContent = selected.ref;
      $('request-title').textContent = selected.service;
      statusBadge($('team-badge'), selected.status);
      $('status').value = selected.status;
      renderRows($('team-data'), [...propertyRows(selected), ...visitRows(selected)]);
      $('inbox').hidden = true;
      $('team-detail').hidden = false;
    } else {
      for (const request of requests) {
        const row = element('button', '', 'request-row');
        row.type = 'button';
        const label = element('span');
        label.append(element('strong', request.service), element('small', request.ref + ' · ' + request.area + ' · ' + formatDate(request.date)));
        const badge = element('span', '', 'badge');
        statusBadge(badge, request.status);
        row.append(label, badge);
        row.addEventListener('click', () => {
          $('team-status').textContent = '';
          renderTeam(request.ref);
          focusDialog(team, $('request-title'));
        });
        $('requests').append(row);
      }
      $('empty').hidden = requests.length > 0;
    }
  } catch {
    setError('team-error', 'The sample requests couldn’t be loaded in this browser.');
  }
}

function openTeam(trigger, ref = '') {
  if (!booking.open) returnFocus = trigger;
  else booking.close();
  $('team-status').textContent = '';
  $('reset-confirm').hidden = true;
  $('reset').hidden = false;
  renderTeam(ref);
  team.showModal();
  focusDialog(team, selectedRef ? $('request-title') : $('team-title'));
}

function updateStatus() {
  const value = $('status').value;
  if (!statuses.includes(value)) return;
  try {
    const requests = readRequests();
    const record = requests.find(request => request.ref === selectedRef);
    if (!record) {
      renderTeam();
      return;
    }
    record.status = value;
    saveRequests(requests);
    statusBadge($('team-badge'), value);
    $('team-status').textContent = record.ref + ' marked ' + value + '.';
    setError('team-error');
  } catch {
    $('status').value = $('team-badge').dataset.status;
    setError('team-error', 'The status couldn’t be saved in this browser.');
  }
}

function resetDemo() {
  try {
    localStorage.removeItem(storageKey);
    clearBooking();
    latestRef = '';
    $('reset-confirm').hidden = true;
    $('reset').hidden = false;
    renderTeam();
    $('team-status').textContent = 'Demo reset. The sample inbox is empty.';
    focusDialog(team, $('inbox-title'));
  } catch {
    setError('team-error', 'The stored sample requests couldn’t be cleared.');
  }
}

for (const button of document.querySelectorAll('[data-book]')) {
  button.addEventListener('click', () => openBooking(button));
}
for (const button of document.querySelectorAll('[data-team]')) {
  button.addEventListener('click', () => openTeam(button));
}
for (const dialog of [booking, team]) {
  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (!booking.open && !team.open) returnFocus?.focus({ preventScroll: true });
  });
}
$('sample').addEventListener('click', chooseSample);
$('show-saved').addEventListener('click', event => openTeam(event.currentTarget, latestRef));
$('back-inbox').addEventListener('click', () => {
  $('team-status').textContent = '';
  renderTeam();
  focusDialog(team, $('inbox-title'));
});
$('status').addEventListener('change', updateStatus);
$('reset').addEventListener('click', () => {
  $('reset-confirm').hidden = false;
  $('reset').hidden = true;
  $('cancel-reset').focus();
});
$('cancel-reset').addEventListener('click', () => {
  $('reset-confirm').hidden = true;
  $('reset').hidden = false;
  $('reset').focus();
});
$('confirm-reset').addEventListener('click', resetDemo);

for (const id of ['size', 'area']) {
  $(id).addEventListener('input', () => $(id).setCustomValidity(''));
}
for (const input of areaInputs) input.addEventListener('change', () => setError('room-error'));
for (const id of ['date', 'time', 'second-date', 'second-time']) {
  $(id).addEventListener('change', () => setError('date-error'));
}
$('remove-alternate').addEventListener('click', () => {
  $('second-date').selectedIndex = 0;
  $('second-time').selectedIndex = 0;
  $('alternate').open = false;
  setError('date-error');
  $('alternate').querySelector('summary').focus();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (step === 0 && validSpace()) showStep(1);
  else if (step === 1 && validDate()) showStep(2);
  else if (step === 2) submitRequest();
});
form.querySelector('[data-back]').addEventListener('click', () => showStep(0));
for (const button of form.querySelectorAll('[data-edit]')) {
  button.addEventListener('click', () => showStep(Number(button.dataset.edit)));
}

showStep(0);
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
