import { statuses, storageKey, $, element, setError, formatDate, readRequests, saveRequests, propertyRows, visitRows, renderRows, focusSection } from './shared.js';

let selectedRef = '';
for (const status of statuses) $('status').add(new Option(status));

function setTeamView(ref = '') {
  const url = new URL(location.href);
  if (ref) url.searchParams.set('request', ref);
  else url.searchParams.delete('request');
  history.replaceState(null, '', url);
  renderTeam(ref);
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
          setTeamView(request.ref);
          focusSection($('request-title'));
        });
        $('requests').append(row);
      }
      $('empty').hidden = requests.length > 0;
    }
  } catch {
    setError('team-error', 'The sample requests couldn’t be loaded in this browser.');
  }
}

function updateStatus() {
  const value = $('status').value;
  if (!statuses.includes(value)) return;
  try {
    const requests = readRequests();
    const record = requests.find(request => request.ref === selectedRef);
    if (!record) {
      setTeamView();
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
    $('reset-confirm').hidden = true;
    $('reset').hidden = false;
    setTeamView();
    $('team-status').textContent = 'Demo reset. The sample inbox is empty.';
    focusSection($('inbox-title'));
  } catch {
    setError('team-error', 'The stored sample requests couldn’t be cleared.');
  }
}

$('back-inbox').addEventListener('click', () => {
  $('team-status').textContent = '';
  setTeamView();
  focusSection($('inbox-title'));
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


renderTeam(new URLSearchParams(location.search).get('request') || '');
window.addEventListener('storage', event => {
  if (event.key === storageKey) renderTeam(selectedRef);
});
