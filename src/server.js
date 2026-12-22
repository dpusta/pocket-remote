import { Bonjour } from 'bonjour-service';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isIPv4 } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createHttpServer } from './http-server.js';
import { KEY_MAP, RemoteDirection } from './keys.js';
import { normalizePairingCode } from './pairing-code.js';
import { AndroidTvClient } from './remote-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const dataDir = process.env.POCKET_REMOTE_DATA_DIR || path.join(root, 'data');
const credentialsFile = path.join(dataDir, 'remote.json');
const port = Number(process.env.PORT || 3000);
const bindHost = process.env.BIND_HOST || '0.0.0.0';
const nativeDiscovery = process.env.POCKET_REMOTE_ANDROID === '1' && bindHost === '127.0.0.1';

const DIRECTION_MAP = Object.freeze({
  short: RemoteDirection.SHORT,
  start_long: RemoteDirection.START_LONG,
  end_long: RemoteDirection.END_LONG,
});

const CONNECTION_TIMEOUT_MS = 15_000;
const STALE_CONNECTION_MS = 25_000;
const RETRY_BACKOFF_MS = [1_000, 2_000, 5_000, 15_000, 30_000, 60_000];
const DISCOVERY_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
const HANDSHAKE_RESET_UNPAIR_THRESHOLD = 3;

const configuredSelfHealRestartMs = Number(process.env.SELF_HEAL_RESTART_MS ?? 120_000);
const SELF_HEAL_RESTART_MS = Number.isFinite(configuredSelfHealRestartMs)
  ? Math.max(0, configuredSelfHealRestartMs)
  : 120_000;

const state = {
  phase: 'searching',
  device: null,
  powered: null,
  volume: null,
  error: null,
};

let credentials = null;
let lastSavedCredentialsJson = null;
let remote = null;
let connectingHost = null;
let connectTimer = null;
let reconnectTimer = null;
let bonjour = null;
let discoveryBrowsers = [];
let lastDiscoveryRefresh = 0;
let discoveryBackoffIndex = 0;
let retryBackoffIndex = 0;
let consecutiveHandshakeResets = 0;
let lastRemoteActivity = 0;
let lastConnectAttempt = 0;
let connectedOnce = false;
let disconnectedSince = 0;
let supervisorRestarting = false;
let textSending = false;
let imeState = {};
let imeWaiters = new Set();
let lastImeTextAt = 0;
let imeTypingSessionUntil = 0;
let broadcastState = () => {};
let manualHost = null;

function publicState() {
  return {
    ...state,
    paired: Boolean(credentials?.cert?.key && credentials?.cert?.cert),
    ...(nativeDiscovery && { manualDiscovery: true }),
  };
}

function updateState(patch) {
  Object.assign(state, patch);
  broadcastState();
}

function currentRetryDelay() {
  return RETRY_BACKOFF_MS[Math.min(retryBackoffIndex, RETRY_BACKOFF_MS.length - 1)];
}

function currentDiscoveryInterval() {
  return DISCOVERY_BACKOFF_MS[Math.min(discoveryBackoffIndex, DISCOVERY_BACKOFF_MS.length - 1)];
}

function resetBackoff() {
  retryBackoffIndex = 0;
  discoveryBackoffIndex = 0;
}

async function loadCredentials() {
  try {
    const raw = await readFile(credentialsFile, 'utf8');
    credentials = JSON.parse(raw);
    lastSavedCredentialsJson = JSON.stringify(credentials, null, 2);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Could not read saved credentials:', error);
  }
}

async function saveCredentials() {
  const serialized = JSON.stringify(credentials, null, 2);
  if (serialized === lastSavedCredentialsJson) return;

  await mkdir(dataDir, { recursive: true });
  const tempFile = `${credentialsFile}.${process.pid}.tmp`;
  await writeFile(tempFile, serialized, { mode: 0o600 });
  await rename(tempFile, credentialsFile);
  lastSavedCredentialsJson = serialized;
}

async function clearCredentials() {
  credentials = null;
  lastSavedCredentialsJson = null;
  try {
    await unlink(credentialsFile);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Could not remove saved credentials:', error);
  }
  broadcastState();
}

function ipv4Address(service) {
  return service.addresses?.find((address) => /^\d{1,3}(\.\d{1,3}){3}$/.test(address));
}

function discover(service) {
  const host = ipv4Address(service);
  if (!host) return;

  if (state.device?.host === host && (connectingHost || state.phase === 'connected')) return;

  const previousHost = state.device?.host;
  state.device = {
    name: service.txt?.fn || service.name || 'Google TV',
    host,
  };

  if (state.phase === 'connected') {
    resetBackoff();
    scheduleReconnect('Chromecast network address changed.', 250);
    return;
  }

  if (previousHost && previousHost !== host) {
    resetBackoff();
  }

  if (connectingHost) {
    broadcastState();
    return;
  }

  updateState({
    phase: credentials ? 'connecting' : 'found',
    error: null,
  });

  if (credentials) void connect(host, false);
}

function startDiscoveryBrowsers() {
  if (!bonjour || process.env.CHROMECAST_HOST) return;

  for (const browser of discoveryBrowsers) {
    browser.stop();
    browser.removeAllListeners();
  }
  discoveryBrowsers = [];
  lastDiscoveryRefresh = Date.now();

  for (const type of ['androidtvremote2', 'googlecast']) {
    const browser = bonjour.find({ type }, discover);
    // bonjour-service does not update a cached service when only its A record
    // changes. Recreating these browsers periodically gives us a fresh cache.
    browser.on('srv-update', discover);
    discoveryBrowsers.push(browser);
  }
}

function refreshDiscovery() {
  if (process.env.CHROMECAST_HOST) return;
  console.info('Refreshing Chromecast discovery');
  discoveryBackoffIndex = Math.min(discoveryBackoffIndex + 1, DISCOVERY_BACKOFF_MS.length - 1);
  startDiscoveryBrowsers();
}

function notifyImeWaiters() {
  for (const waiter of imeWaiters) waiter();
}

function teardownRemote() {
  const oldRemote = remote;
  remote = null;
  lastRemoteActivity = 0;
  imeState = {};
  notifyImeWaiters();

  if (!oldRemote) return;
  oldRemote.removeAllListeners();
  oldRemote.destroy();
}

function scheduleReconnect(reason, delay = currentRetryDelay()) {
  if (!credentials || !state.device || reconnectTimer) return;

  console.info(`Scheduling Chromecast reconnect (${Math.round(delay / 1000)}s): ${reason}`);
  if (connectedOnce && !disconnectedSince) disconnectedSince = Date.now();
  connectingHost = null;
  teardownRemote();
  updateState({ phase: 'connecting', error: null });

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect(state.device.host, false, true);
  }, delay);
}

function verifyImeText(expected, previousCounterField, timeout = 3_000) {
  const expectedChars = [...expected];

  return new Promise((resolve, reject) => {
    let latest = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      imeWaiters.delete(check);
    };

    const finishError = () => {
      const latestChars = [...latest];
      const mismatch = expectedChars.findIndex((character, index) => latestChars[index] !== character);
      if (mismatch >= 0 && latestChars.length >= expectedChars.length) {
        reject(new Error(`The TV altered the character at position ${mismatch + 1}. Nothing was submitted.`));
      } else {
        reject(new Error(`The TV accepted ${latestChars.length} of ${expectedChars.length} characters. Nothing was submitted.`));
      }
    };

    const check = () => {
      if (settled) return;
      if (!remote) {
        settled = true;
        cleanup();
        reject(new Error('Chromecast disconnected while sending text.'));
        return;
      }
      if (imeState.counterField !== previousCounterField && typeof imeState.value === 'string') {
        latest = imeState.value;
        if (latest.length >= expected.length) {
          settled = true;
          cleanup();
          if (latest === expected) resolve();
          else finishError();
        }
      }
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (latest === expected) resolve();
      else finishError();
    }, timeout);

    imeWaiters.add(check);
    check();
  });
}

function handlePairingRevoked() {
  consecutiveHandshakeResets = 0;
  connectingHost = null;
  clearTimeout(connectTimer);
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  teardownRemote();
  void clearCredentials();
  updateState({
    phase: 'found',
    error: 'The saved pairing no longer works. Pair this TV again.',
  });
}

async function connect(host, pairing, force = false) {
  if (!host) throw new Error('No Chromecast has been found yet.');
  if (!force && (connectingHost === host || state.phase === 'connected')) return;

  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  teardownRemote();
  connectingHost = host;
  lastConnectAttempt = Date.now();
  updateState({
    phase: pairing ? 'pairing' : 'connecting',
    error: null,
  });
  clearTimeout(connectTimer);

  try {
    const currentRemote = new AndroidTvClient(host, {
      pairingPort: 6467,
      remotePort: 6466,
      serviceName: 'Pocket Remote',
      cert: pairing ? null : credentials?.cert || null,
    });
    remote = currentRemote;

    currentRemote.on('activity', () => {
      if (remote === currentRemote) lastRemoteActivity = Date.now();
    });

    currentRemote.on('ime', (update) => {
      if (remote !== currentRemote) return;
      imeState = { ...imeState, ...update };
      notifyImeWaiters();
    });

    currentRemote.on('secret', () => {
      if (remote !== currentRemote) return;
      clearTimeout(connectTimer);
      updateState({ phase: 'code', error: null });
    });

    currentRemote.on('ready', async () => {
      if (remote !== currentRemote) return;
      clearTimeout(connectTimer);
      connectingHost = null;
      connectedOnce = true;
      disconnectedSince = 0;
      consecutiveHandshakeResets = 0;
      resetBackoff();
      lastRemoteActivity = Date.now();
      console.info(`Connected to Chromecast at ${host}`);
      // Remember the address too: after a restart the TV may be asleep and
      // silent on mDNS, and without a host we would have nothing to retry.
      credentials = {
        cert: currentRemote.getCertificate(),
        device: { name: state.device?.name || 'Google TV', host },
      };
      updateState({ phase: 'connected', error: null });
      try {
        await saveCredentials();
      } catch (error) {
        updateState({
          error: `Connected, but credentials could not be saved: ${error.message}`,
        });
      }
    });

    currentRemote.on('powered', (powered) => {
      if (remote === currentRemote) updateState({ powered });
    });

    currentRemote.on('volume', (volume) => {
      if (remote === currentRemote) updateState({ volume });
    });

    currentRemote.on('authRejected', () => {
      if (remote !== currentRemote || pairing) return;
      console.warn('Chromecast rejected client certificate during TLS handshake.');
      handlePairingRevoked();
    });

    currentRemote.on('handshakeReset', () => {
      if (remote !== currentRemote || pairing) return;
      consecutiveHandshakeResets += 1;
      if (consecutiveHandshakeResets >= HANDSHAKE_RESET_UNPAIR_THRESHOLD) {
        console.warn(`Chromecast reset TLS handshake ${consecutiveHandshakeResets} times; clearing credentials.`);
        handlePairingRevoked();
      }
    });

    currentRemote.on('error', (error) => {
      if (remote !== currentRemote) return;
      updateState({ error: error.message || 'Chromecast connection error.' });
    });

    currentRemote.on('close', () => {
      if (remote !== currentRemote) return;
      scheduleReconnect('remote socket closed');
    });

    connectTimer = setTimeout(() => {
      if (
        remote === currentRemote
        && (state.phase === 'connecting' || state.phase === 'pairing')
      ) {
        connectingHost = null;
        teardownRemote();
        if (credentials) {
          retryBackoffIndex = Math.min(retryBackoffIndex + 1, RETRY_BACKOFF_MS.length - 1);
        }
        console.info(`Chromecast connection to ${host} timed out`);
        updateState({
          phase: credentials ? 'found' : 'error',
          error: 'The Chromecast did not respond. Check that it is awake and on the same network.',
        });
      }
    }, CONNECTION_TIMEOUT_MS);

    void currentRemote.start()
      .then((started) => {
        if (remote !== currentRemote) return;
        if (!started && state.phase !== 'connected' && state.phase !== 'code') {
          clearTimeout(connectTimer);
          connectingHost = null;
          teardownRemote();
          updateState({
            phase: 'error',
            error: state.error || 'Pairing was not accepted by the TV. Start pairing again.',
          });
        }
      })
      .catch((error) => {
        if (remote !== currentRemote) return;
        clearTimeout(connectTimer);
        connectingHost = null;
        teardownRemote();
        console.info(`Chromecast connection to ${host} failed: ${error?.code || error?.message || error}`);
        if (credentials && !pairing) {
          if (error?.code !== 'ECONNRESET') consecutiveHandshakeResets = 0;
          retryBackoffIndex = Math.min(retryBackoffIndex + 1, RETRY_BACKOFF_MS.length - 1);
          if (connectedOnce && !disconnectedSince) disconnectedSince = Date.now();
        }
        updateState({
          phase: 'error',
          error: error?.message || 'Could not connect to the Chromecast.',
        });
      });
  } catch (error) {
    connectingHost = null;
    updateState({ phase: 'error', error: error.message });
    throw error;
  }
}

const httpApp = createHttpServer({
  publicDir: path.join(root, 'public'),
  getState: publicState,
  handlers: {
    async device(body) {
      if (!nativeDiscovery) return { status: 404, body: { error: 'Not found.' } };
      const host = typeof body?.host === 'string' ? body.host.trim() : '';
      if (!isIPv4(host)) {
        return { status: 400, body: { error: 'Enter the TV’s IPv4 address, for example 192.168.1.50.' } };
      }

      const manual = body?.manual === true;
      const name = typeof body?.name === 'string' && body.name.trim()
        ? body.name.trim().slice(0, 128)
        : 'Google TV';
      if (manual) {
        manualHost = host;
        clearTimeout(connectTimer);
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
        connectingHost = null;
        consecutiveHandshakeResets = 0;
        teardownRemote();
        resetBackoff();
        // An explicit choice replaces any incomplete automatic connection.
        state.phase = 'searching';
      } else {
        const current = state.device;
        // Ignore repeated announcements and avoid switching devices during pairing
        // or a healthy connection. Allow the same TV to be rediscovered at a new IP.
        if (
          (manualHost && host !== manualHost)
          || current?.host === host
          || connectingHost
          || state.phase === 'connected'
          || (current && current.name !== name && (credentials || state.phase !== 'error'))
        ) {
          return { status: 202, body: publicState() };
        }
      }

      discover({ name, addresses: [host] });
      return { status: 202, body: publicState() };
    },

    async pair() {
      if (!state.device) return { status: 409, body: { error: 'No Chromecast found.' } };
      resetBackoff();
      await connect(state.device.host, true, true);
      return { status: 202, body: publicState() };
    },

    async pairCode(body) {
      const code = normalizePairingCode(body?.code);
      if (state.phase !== 'code' || !remote) {
        return { status: 409, body: { error: 'The TV is not waiting for a pairing code.' } };
      }
      if (!code) {
        return { status: 400, body: { error: 'Enter all 6 letters and numbers shown on the TV.' } };
      }

      updateState({ phase: 'connecting', error: null });
      clearTimeout(connectTimer);
      const currentRemote = remote;
      connectTimer = setTimeout(() => {
        if (remote === currentRemote && state.phase === 'connecting') {
          connectingHost = null;
          teardownRemote();
          updateState({
            phase: 'error',
            error: 'Pairing did not complete. Check the code and try again.',
          });
        }
      }, CONNECTION_TIMEOUT_MS);

      const accepted = remote.sendCode(code);
      if (!accepted) {
        clearTimeout(connectTimer);
        connectingHost = null;
        teardownRemote();
        const errorMessage = 'That code was rejected. Start pairing again and enter the new 6-character code.';
        updateState({ phase: 'error', error: errorMessage });
        return { status: 400, body: { error: errorMessage } };
      }

      return { status: 202, body: publicState() };
    },

    async key(body) {
      const requestedKey = body?.key;
      const requestedDirection = body?.direction ?? 'short';
      if (!(requestedDirection in DIRECTION_MAP)) {
        return { status: 400, body: { error: 'Unknown key direction.' } };
      }
      if (textSending && (requestedKey === 'enter' || requestedKey === 'keyboard_enter')) {
        return { status: 409, body: { error: 'Wait for the text to finish transferring.' } };
      }
      const key = requestedKey === 'enter' && Date.now() - lastImeTextAt < 3_000
        ? 'keyboard_enter'
        : requestedKey;
      if (state.phase !== 'connected' || !remote) {
        return { status: 409, body: { error: 'Chromecast is not connected.' } };
      }
      if (key !== 'power' && !(key in KEY_MAP)) {
        return { status: 400, body: { error: 'Unknown remote key.' } };
      }
      if (!remote.isWritable()) {
        resetBackoff();
        scheduleReconnect('key pressed while socket was unavailable', 250);
        return { status: 503, body: { error: 'Chromecast is reconnecting. Try again in a moment.' } };
      }

      try {
        if (key === 'power') remote.sendPower();
        else remote.sendKey(KEY_MAP[key], DIRECTION_MAP[requestedDirection]);
        if (key === 'keyboard_enter' || key === 'home' || key === 'back') {
          imeTypingSessionUntil = 0;
        }
        return { status: 204 };
      } catch (error) {
        return { status: 503, body: { error: error.message } };
      }
    },

    async text(body) {
      const text = typeof body?.text === 'string' ? body.text : '';
      if (state.phase !== 'connected' || !remote) {
        return { status: 409, body: { error: 'Chromecast is not connected.' } };
      }
      if (!text || text.length > 256) {
        return { status: 400, body: { error: 'Text must contain between 1 and 256 characters.' } };
      }
      if (textSending) {
        return { status: 409, body: { error: 'Text is already being sent.' } };
      }
      if (!remote.isWritable()) {
        resetBackoff();
        scheduleReconnect('text entered while socket was unavailable', 250);
        return { status: 503, body: { error: 'Chromecast is reconnecting. Try again in a moment.' } };
      }

      textSending = true;
      try {
        console.info(`Sending IME text (${[...text].length} characters)`);
        const continuingSession = Date.now() < imeTypingSessionUntil;
        if (!continuingSession) {
          // Android TV Remote Service rejects IME batches while its virtual
          // keyboard is visible. Hide it once at the start of a typing session.
          remote.sendKey(KEY_MAP.back, RemoteDirection.SHORT);
          await new Promise((resolve) => setTimeout(resolve, 350));
        }

        const existingValue = continuingSession && typeof imeState.value === 'string'
          ? imeState.value
          : '';
        const expectedValue = existingValue + text;
        const previousCounterField = imeState.counterField;
        remote.sendImeText(text, imeState);
        lastImeTextAt = Date.now();
        await verifyImeText(expectedValue, previousCounterField);
        imeTypingSessionUntil = Date.now() + 10_000;
        console.info(`IME text verified (${[...expectedValue].length} total characters)`);
        return { status: 204 };
      } catch (error) {
        return { status: 503, body: { error: error.message } };
      } finally {
        textSending = false;
      }
    },

    async reconnect() {
      resetBackoff();
      consecutiveHandshakeResets = 0;
      if (!state.device) {
        refreshDiscovery();
        return { status: 202, body: publicState() };
      }
      connectingHost = null;
      await connect(state.device.host, !credentials, true);
      return { status: 202, body: publicState() };
    },
  },
});

broadcastState = httpApp.broadcastState;

await loadCredentials();

if (process.env.CHROMECAST_HOST) {
  discover({
    name: process.env.CHROMECAST_NAME || 'Google TV',
    addresses: [process.env.CHROMECAST_HOST],
  });
} else {
  if (credentials?.cert && credentials.device?.host) {
    // Start from the last address that worked; mDNS still corrects it if DHCP moved the TV.
    discover({ name: credentials.device.name, addresses: [credentials.device.host] });
  }
  // Android supplies discoveries through its platform NSD service.
  if (!nativeDiscovery) {
    bonjour = new Bonjour();
    bonjour.server.mdns.on('error', (error) => {
      console.error('mDNS discovery error:', error.message);
      if (!state.device) {
        updateState({
          phase: 'error',
          error: 'Network discovery is unavailable. Run the server with access to mDNS/UDP 5353.',
        });
      }
    });
    startDiscoveryBrowsers();
  }
}

httpApp.server.listen(port, bindHost, () => {
  console.log(`Pocket Remote listening on http://${bindHost}:${httpApp.server.address().port}`);
});

const watchdog = setInterval(() => {
  if (credentials && state.device && state.phase === 'connected' && remote) {
    const stale = lastRemoteActivity > 0 && Date.now() - lastRemoteActivity > STALE_CONNECTION_MS;
    if (!remote.isWritable() || stale) {
      scheduleReconnect(stale ? 'remote stopped sending keepalive messages' : 'remote socket unavailable', 1_000);
    }
    return;
  }

  if (
    bonjour
    && !process.env.CHROMECAST_HOST
    && Date.now() - lastDiscoveryRefresh >= currentDiscoveryInterval()
    && state.phase !== 'code'
    && state.phase !== 'pairing'
  ) {
    refreshDiscovery();
  }

  // Discovery above must keep running while no TV is known yet.
  if (!credentials || !state.device) return;

  if (
    SELF_HEAL_RESTART_MS > 0
    && connectedOnce
    && disconnectedSince > 0
    && Date.now() - disconnectedSince >= SELF_HEAL_RESTART_MS
    && !supervisorRestarting
  ) {
    supervisorRestarting = true;
    console.error(
      `Chromecast recovery failed for ${Math.round(SELF_HEAL_RESTART_MS / 1000)} seconds; restarting Pocket Remote`,
    );
    process.exitCode = 1;
    shutdown();
    setTimeout(() => process.exit(1), 1_000).unref();
    return;
  }

  if (
    !reconnectTimer
    && !connectingHost
    && state.phase !== 'code'
    && state.phase !== 'pairing'
    && Date.now() - lastConnectAttempt >= currentRetryDelay()
  ) {
    scheduleReconnect('periodic retry', 0);
  }
}, 5_000);

function shutdown() {
  clearInterval(watchdog);
  clearTimeout(connectTimer);
  clearTimeout(reconnectTimer);
  for (const browser of discoveryBrowsers) browser.stop();
  discoveryBrowsers = [];
  bonjour?.destroy();
  teardownRemote();
  httpApp.close();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
