const $ = (id) => document.getElementById(id);
const access = $('access'),
  duration = $('duration'),
  hours = $('hours'),
  state = $('state'),
  remaining = $('remaining');
let grant;
duration.onchange = () => {
  $('custom').hidden = duration.value !== 'custom';
  if (!$('custom').hidden) hours.focus();
};
duration.onkeydown = hours.onkeydown = (event) => {
  if (grant && duration.value && event.key === 'Enter' && !event.repeat) {
    event.preventDefault();
    apply('renew');
  }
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
  access.checked = !!until;
  access.disabled = false;
  access.hidden = false;
  $('options').hidden = status === 'connecting';
  $('prompt').textContent = until ? 'Press Enter to change duration from now' : 'Allow access for';
  duration.value = until ? '' : '15';
  $('custom').hidden = true;
  grant = until;
  remaining.textContent = '';
  if (status === 'connecting') {
    state.textContent = 'Connecting…';
    timer = setTimeout(update, 350);
  } else if (status === 'unsaved')
    state.textContent = 'Off, but the setting couldn’t be saved. Disable Bitter Browser to keep it off after a restart.';
  else if (status === 'saveError') state.textContent = 'Off. Couldn’t save the duration.';
  else if (status === 'error') state.textContent = 'Can’t connect. Check the browser registration and make sure Bitter Browser is off in other profiles.';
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
    const data = await chrome.runtime.sendMessage({ action, ms, until: grant });
    if (!Number.isSafeInteger(data?.until)) throw Error('Missing access state');
    if (id === latest) render(data);
  } catch {
    if (id !== latest) return;
    access.disabled = true;
    access.hidden = true;
    $('options').hidden = true;
    remaining.textContent = '';
    state.textContent = 'Unknown. Reopen this menu.';
  }
}
function apply(action) {
  const value = duration.value;
  if (!value || (value === 'custom' && !hours.reportValidity())) {
    access.checked = !!grant;
    return;
  }
  const minutes = value === 'custom' ? hours.valueAsNumber * 60 : Number(value);
  update(action, minutes === -1 ? -1 : Math.round(minutes * 60000));
}
access.onchange = () => access.checked ? apply('on') : update('off');
chrome.storage.onChanged.addListener((changes) => {
  if (changes.debugUntil && !changes.debugUntil.newValue) update();
});
chrome.runtime.onMessage.addListener((message) => {
  if (message.action === 'unsaved') update();
});
update();
