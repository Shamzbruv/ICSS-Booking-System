import { rooms, service, $, element, setError, formatDate, readRequests, saveRequests, propertyRows, visitRows, renderRows, focusSection } from './shared.js';

const form = $('request-form');
const panels = [...form.querySelectorAll('[data-step]')];
const progress = [...$('progress').children];
const areaInputs = [];
const windows = ['8:00 am – 11:00 am', '11:00 am – 2:00 pm', '2:00 pm – 5:00 pm'];
let step = 0;

for (const room of rooms) {
  const label = element('label', '', 'check');
  const input = element('input');
  input.type = 'checkbox';
  input.value = room.name;
  areaInputs.push(input);
  label.append(input, element('span', room.name));
  $('room-choices').append(label);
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


function renderAside() {
  const request = currentRequest();
  renderRows($('aside-summary'), [
    ['Space', [request.property, request.size].filter(Boolean).join(' · ') || 'Add your property details'],
    ['Rooms to clean', request.rooms.join(', ') || 'Choose the areas that need attention'],
    ['Preferred visit', [request.date ? formatDate(request.date) : '', request.time].filter(Boolean).join(' · ') || 'Choose a sample date and time']
  ]);
}

function showStep(next, moveFocus = true) {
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
  renderAside();
  if (moveFocus) focusSection(panels[step].querySelector('h2'));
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

function chooseSample(next = 1) {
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
  showStep(next, next !== 0);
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
    const ref = 'EMP-' + nextNumber;
    saveRequests([{ ...currentRequest(), ref, status: 'New' }, ...requests]);
    $('new-ref').textContent = ref;
    form.hidden = true;
    $('progress').hidden = true;
    $('success').hidden = false;
    $('show-saved').href = './team.html?request=' + encodeURIComponent(ref);
    focusSection($('success-title'));
  } catch {
    setError('save-error', 'This browser couldn’t save the sample request. Your form entries are still here.');
  }
}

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


$('sample').addEventListener('click', () => chooseSample());
$('start-again').addEventListener('click', clearBooking);
form.addEventListener('input', renderAside);
form.addEventListener('change', renderAside);
if (new URLSearchParams(location.search).get('example') === 'two-bedroom') chooseSample(0);
else showStep(0, false);
$('sample').disabled = false;
$('continue-date').disabled = false;
