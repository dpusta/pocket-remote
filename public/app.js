const scrim = document.querySelector('#scrim');
const sheetEyebrow = document.querySelector('#sheetEyebrow');
const sheetTitle = document.querySelector('#sheetTitle');
const sheetBody = document.querySelector('#sheetBody');
const actionButton = document.querySelector('#actionButton');
const codeForm = document.querySelector('#codeForm');
const pairCode = document.querySelector('#pairCode');
const manualDevice = document.querySelector('#manualDevice');
const deviceForm = document.querySelector('#deviceForm');
const deviceHost = document.querySelector('#deviceHost');
const toast = document.querySelector('#toast');
const keys = [...document.querySelectorAll('[data-key]')];
const keyboardButton = document.querySelector('#keyboardButton');
const keyboardOverlay = document.querySelector('#keyboardOverlay');
const keyboardForm = document.querySelector('#keyboardForm');
const keyboardText = document.querySelector('#keyboardText');
const keyboardCancel = document.querySelector('#keyboardCancel');

const HOLD_DELAY_MS = 350;
const REPEAT_INTERVAL_MS = 110;
const SHORTCUT_MAP = Object.freeze({
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Enter: 'enter',
  Backspace: 'back',
  Escape: 'back',
  h: 'home',
  H: 'home',
  m: 'mute',
  M: 'mute',
  '+': 'volume_up',
  '=': 'volume_up',
  '-': 'volume_down',
});

let currentState = null;
let lastRenderedSignature = null;
let previousPhase = null;
let eventSource = null;
let reconnectTimer = null;
let toastTimer = null;
let serverOffline = false;

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options.headers },
  });
  if (response.status === 204) return null;
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'Request failed.');
  return body;
}

function showToast(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
}

function setControlsEnabled(enabled) {
  for (const key of keys) key.disabled = !enabled;
  keyboardButton.disabled = !enabled;
}

function renderOffline() {
  serverOffline = true;
  lastRenderedSignature = null;
  setControlsEnabled(false);
  scrim.hidden = false;
  actionButton.hidden = true;
  codeForm.hidden = true;
  manualDevice.hidden = true;
  sheetEyebrow.textContent = 'OFFLINE';
  sheetTitle.textContent = 'Server unreachable';
  sheetBody.textContent = 'Reconnecting to Pocket Remote…';
}

function render(state) {
  serverOffline = false;
  const signature = JSON.stringify([state.phase, state.device, state.error, state.paired, state.manualDiscovery]);
  currentState = state;
  if (signature === lastRenderedSignature) return;
  lastRenderedSignature = signature;

  const connected = state.phase === 'connected';
  const enteredCodePhase = state.phase === 'code' && previousPhase !== 'code';
  previousPhase = state.phase;

  setControlsEnabled(connected);
  scrim.hidden = connected;
  actionButton.hidden = true;
  codeForm.hidden = state.phase !== 'code';
  manualDevice.hidden = !state.manualDiscovery || !['searching', 'found', 'error'].includes(state.phase);
  sheetEyebrow.textContent = state.device?.name ? state.device.name.toUpperCase() : 'SETUP';

  if (state.phase === 'searching') {
    sheetTitle.textContent = 'Finding your TV';
    sheetBody.textContent = location.hostname === '127.0.0.1' || location.hostname === 'localhost'
      ? 'Keep this device on the same Wi-Fi network as your Chromecast.'
      : 'Keep this phone and the server on the same network as your Chromecast.';
  } else if (state.phase === 'found') {
    sheetTitle.textContent = state.paired ? 'Reconnect to your TV' : `Pair with ${state.device?.name || 'your TV'}`;
    sheetBody.textContent = state.paired
      ? 'The saved connection needs to be started again.'
      : 'A pairing code will appear on your TV. You only need to do this once.';
    actionButton.textContent = state.paired ? 'Reconnect' : 'Pair this TV';
    actionButton.hidden = false;
  } else if (state.phase === 'pairing' || state.phase === 'connecting') {
    sheetTitle.textContent = state.phase === 'pairing' ? 'Starting pairing' : 'Connecting';
    sheetBody.textContent = 'This should only take a moment.';
  } else if (state.phase === 'code') {
    sheetTitle.textContent = 'Enter the TV code';
    sheetBody.textContent = `Type the code shown on ${state.device?.name || 'your TV'}.`;
    if (enteredCodePhase) {
      setTimeout(() => pairCode.focus(), 80);
    }
  } else if (state.phase === 'error') {
    sheetTitle.textContent = 'Could not connect';
    sheetBody.textContent = state.error || 'Check the Chromecast and try again.';
    actionButton.textContent = 'Try again';
    actionButton.hidden = false;
  }
}

async function refresh() {
  try {
    render(await api('/api/status'));
  } catch {
    renderOffline();
  }
}

function disconnectEvents() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
}

function connectEvents() {
  if (document.hidden || eventSource) return;

  const source = new EventSource('/api/events');
  eventSource = source;

  source.addEventListener('status', (event) => {
    try {
      render(JSON.parse(event.data));
    } catch {
      // Ignore malformed status event
    }
  });

  source.addEventListener('error', () => {
    if (eventSource !== source) return;
    if (source.readyState === EventSource.CLOSED) {
      source.close();
      eventSource = null;
      renderOffline();
      reconnectTimer = setTimeout(connectEvents, 2000);
    } else if (!serverOffline) {
      void refresh();
    }
  });
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    disconnectEvents();
  } else {
    connectEvents();
  }
});

async function sendKey(key) {
  if (navigator.vibrate) navigator.vibrate(10);
  try {
    await api('/api/key', { method: 'POST', body: JSON.stringify({ key }) });
    return true;
  } catch (error) {
    showToast(error.message);
    void refresh();
    return false;
  }
}

actionButton.addEventListener('click', async () => {
  actionButton.disabled = true;
  try {
    const endpoint = currentState?.paired || !currentState?.device ? '/api/reconnect' : '/api/pair';
    render(await api(endpoint, { method: 'POST', body: '{}' }));
  } catch (error) {
    showToast(error.message);
  } finally {
    actionButton.disabled = false;
  }
});

deviceForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const submit = deviceForm.querySelector('button');
  submit.disabled = true;
  try {
    render(await api('/api/device', {
      method: 'POST',
      body: JSON.stringify({ host: deviceHost.value, manual: true }),
    }));
    manualDevice.open = false;
    deviceHost.blur();
  } catch (error) {
    showToast(error.message);
  } finally {
    submit.disabled = false;
  }
});

codeForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  try {
    render(await api('/api/pair/code', { method: 'POST', body: JSON.stringify({ code: pairCode.value }) }));
    pairCode.value = '';
  } catch (error) {
    showToast(error.message);
    void refresh();
  }
});

let activeRepeat = null;

function stopRepeat() {
  if (!activeRepeat) return;
  clearTimeout(activeRepeat.delayTimer);
  clearInterval(activeRepeat.intervalTimer);
  activeRepeat.button.classList.remove('pressed');
  activeRepeat = null;
}

for (const button of keys) {
  const key = button.dataset.key;
  if (button.dataset.repeat === 'true') {
    button.addEventListener('pointerdown', (event) => {
      if (button.disabled || (event.pointerType === 'mouse' && event.button !== 0)) return;
      event.preventDefault();
      stopRepeat();
      button.classList.add('pressed');
      button.setPointerCapture?.(event.pointerId);

      let inFlight = true;
      void sendKey(key).finally(() => { inFlight = false; });

      const repeatState = {
        button,
        delayTimer: null,
        intervalTimer: null,
      };
      repeatState.delayTimer = setTimeout(() => {
        if (activeRepeat !== repeatState) return;
        repeatState.intervalTimer = setInterval(() => {
          if (activeRepeat !== repeatState || inFlight || button.disabled) return;
          inFlight = true;
          void sendKey(key).then((ok) => {
            if (!ok) stopRepeat();
          }).finally(() => {
            inFlight = false;
          });
        }, REPEAT_INTERVAL_MS);
      }, HOLD_DELAY_MS);
      activeRepeat = repeatState;
    });

    button.addEventListener('pointerup', stopRepeat);
    button.addEventListener('pointercancel', stopRepeat);
    button.addEventListener('lostpointercapture', stopRepeat);
  } else {
    button.addEventListener('click', () => {
      if (button.disabled) return;
      void sendKey(key);
    });
  }
}

window.addEventListener('blur', stopRepeat);

function closeKeyboard() {
  keyboardText.value = '';
  keyboardOverlay.hidden = true;
}

keyboardButton.addEventListener('click', () => {
  if (keyboardButton.disabled) return;
  keyboardText.value = '';
  keyboardOverlay.hidden = false;
  setTimeout(() => keyboardText.focus(), 50);
});

keyboardCancel.addEventListener('click', closeKeyboard);

keyboardOverlay.addEventListener('click', (event) => {
  if (event.target === keyboardOverlay) closeKeyboard();
});

keyboardForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = keyboardText.value;
  if (!text) return;

  const submit = keyboardForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    await api('/api/text', { method: 'POST', body: JSON.stringify({ text }) });
    await new Promise((resolve) => setTimeout(resolve, 150));
    await api('/api/key', { method: 'POST', body: JSON.stringify({ key: 'keyboard_enter' }) });
    closeKeyboard();
  } catch (error) {
    showToast(error.message);
  } finally {
    submit.disabled = false;
  }
});

document.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (!keyboardOverlay.hidden || !scrim.hidden) return;
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;

  const mapped = SHORTCUT_MAP[event.key];
  if (!mapped) return;
  event.preventDefault();
  const button = keys.find((el) => el.dataset.key === mapped);
  if (button) {
    button.classList.add('pressed');
    setTimeout(() => button.classList.remove('pressed'), 120);
  }
  void sendKey(mapped);
});

connectEvents();
