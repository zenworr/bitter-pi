const $ = (id) => document.getElementById(id);
const access = $('access'),
  duration = $('duration'),
  hours = $('hours'),
  state = $('state'),
  remaining = $('remaining');
duration.onchange = () => {
  $('custom').hidden = duration.value !== 'custom';
  if (!$('custom').hidden) hours.focus();
};
let timer;
function countdown(until) {
  const ms = until - Date.now();
  if (ms <= 0) return update();
  const s = Math.ceil(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor(s / 60) % 60;
  const parts = [h && `${h}h`, m && `${m}m`, `${s % 60}s`];
  remaining.textContent = ` · ${parts.filter(Boolean).join(' ')} left`;
  timer = setTimeout(() => countdown(until), ms % 1000 || 1000);
}
function render({ status, until }) {
  if (until && !monitor) watch();
  access.checked = !!until;
  access.disabled = false;
  access.hidden = false;
  $('options').hidden = !!until;
  remaining.textContent = '';
  if (status === 'connecting') {
    state.textContent = 'Connecting…';
    timer = setTimeout(update, 350);
  } else if (status === 'unsaved')
    state.textContent = 'Off for now, but your browser couldn’t save this setting, so access may turn back on. To prevent that, turn off Bitter Browser on your browser’s extensions page.';
  else if (status === 'saveError') state.textContent = 'Off. Your browser couldn’t save this setting. Turn access on to try again.';
  else if (status === 'error') state.textContent = 'Off. Bitter Browser can’t reach its helper program on this computer. If access is on in another browser or profile, turn it off there and try again. Otherwise, run /browser in Pi and follow its steps.';
  else if (!until) state.textContent = 'Off';
  else if (until === -1) state.textContent = 'On until you turn it off';
  else {
    state.textContent = 'On';
    countdown(until);
  }
}
let latest = 0;
async function update(action = 'get', ms) {
  clearTimeout(timer);
  const id = ++latest;
  try {
    const data = await chrome.runtime.sendMessage({ action, ms });
    if (!Number.isSafeInteger(data?.until)) throw Error('Missing access state');
    if (id === latest) render(data);
  } catch {
    if (id !== latest) return;
    access.disabled = true;
    access.hidden = true;
    $('options').hidden = true;
    remaining.textContent = '';
    state.textContent = 'Can’t tell whether access is on. Close this popup, then click the Bitter Browser icon in your browser’s toolbar or extensions menu.';
  }
}
access.onchange = () => {
  if (!access.checked) return update('off');
  const value = duration.value;
  if (value === 'custom' && !hours.reportValidity()) {
    access.checked = false;
    return;
  }
  const minutes = value === 'custom' ? hours.valueAsNumber * 60 : Number(value);
  update('on', minutes === -1 ? -1 : Math.round(minutes * 60000));
};
chrome.storage.onChanged.addListener((changes) => {
  if (changes.debugUntil && !changes.debugUntil.newValue) update();
});
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'unsaved') update();
});
let monitor;
const rows = new Map();
let aging;
function ageRows() {
  const now = Date.now();
  for (const { row, client } of rows.values()) {
    const seconds = Math.max(0, Math.floor((now - client.at) / 1000));
    const active = client.active || (client.actions > 0 && seconds < 2);
    row.classList.toggle('active', active);
    row.querySelector('span').textContent = active ? client.action : client.listening ? 'Listening' : 'Idle';
    row.querySelector('time').textContent = client.active || seconds < 2 ? 'now'
      : seconds < 60 ? `${seconds}s ago`
      : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago` : `${Math.floor(seconds / 3600)}h ago`;
  }
}
function count(n, unit) {
  if (n == null) return '';
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}
function tooltip({ name, project, host, session, run, captures, inputs, calls }) {
  const identity = [name, project, host].filter(Boolean).join(' · ');
  const ids = [session && `Session ${session}`, run && `Run ${run}`].filter(Boolean).join(' · ');
  const totals = [count(captures, 'capture'), count(inputs, 'input'), count(calls, 'browser call')].filter(Boolean).join(' · ');
  return [identity, ids, totals].filter(Boolean).join('\n');
}
function showClients({ on, canDisconnect, clients }) {
  $('monitor').hidden = !on;
  const n = clients.length;
  $('count').textContent = n === 1 ? '1 agent connected' : (n || 'No') + ' agents connected';
  // Keep the focused button and scroll position across activity updates.
  const live = new Set(clients.map(c => c.id));
  for (const [id, { row }] of rows) {
    if (live.has(id)) continue;
    if (row.contains(document.activeElement)) $('count').focus();
    row.remove();
    rows.delete(id);
  }
  for (const client of clients) {
    const { id, name, project, host, actions } = client;
    let row = rows.get(id)?.row;
    if (!row) {
      row = $('row').content.firstElementChild.cloneNode(true);
      const label = [name, project].filter(Boolean).join(' · ');
      row.querySelector('b').textContent = label;
      const button = row.querySelector('button');
      button.setAttribute('aria-label', 'Disconnect ' + label);
      button.onclick = () => monitor.postMessage({ disconnect: id });
      $('clients').append(row);
    }
    const details = tooltip(client);
    row.querySelector('b').title = details;
    const button = row.querySelector('button');
    button.hidden = !canDisconnect;
    button.setAttribute('aria-description', details);
    row.querySelector('small').textContent = [host, count(actions, 'action')].filter(Boolean).join(' · ');
    rows.set(id, { row, client });
  }
  ageRows();
  if (n) aging ??= setInterval(ageRows, 1000);
  else {
    clearInterval(aging);
    aging = undefined;
  }
}
// An idle service worker can close its ports while the popup is still open.
function watch() {
  monitor = chrome.runtime.connect({ name: 'monitor' });
  monitor.onMessage.addListener(showClients);
  monitor.onDisconnect.addListener(() => {
    monitor = undefined;
    showClients({ on: false, clients: [] });
  });
}
update();
