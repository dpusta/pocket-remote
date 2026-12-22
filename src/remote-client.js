import EventEmitter from 'node:events';
import tls from 'node:tls';
import { generateClientCertificate } from './cert.js';
import { RemoteDirection, RemoteKeyCode } from './keys.js';
import { createFrameDecoder } from './proto.js';
import {
  ACTIVE_REMOTE_FEATURES,
  PairingStatus,
  computePairingSecret,
  decodePairingMessage,
  decodeRemoteMessage,
  encodePairingConfiguration,
  encodePairingOption,
  encodePairingRequest,
  encodePairingSecret,
  encodeRemoteConfigure,
  encodeRemoteImeBatchEdit,
  encodeRemoteKeyInject,
  encodeRemotePingResponse,
  encodeRemoteSetActive,
  extractImeState,
} from './remote-protocol.js';

const TLS_CERT_REJECT_CODES = new Set([
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
  'ERR_SSL_TLSV1_ALERT_BAD_CERTIFICATE',
  'ERR_SSL_TLSV1_ALERT_CERTIFICATE_UNKNOWN',
  'ERR_SSL_SSLV3_ALERT_BAD_CERTIFICATE',
  'ERR_SSL_TLSV1_ALERT_ACCESS_DENIED',
]);

function redactDebugPayload(payload) {
  return JSON.stringify(payload).replace(/"value"\s*:\s*"(?:\\.|[^"\\])*"/g, '"value":"[redacted]"');
}

export function debugLog(...args) {
  if (process.env.DEBUG_REMOTE !== '1') return;
  console.debug(...args.map((arg) => (
    typeof arg === 'string'
      ? arg.replace(/"value"\s*:\s*"(?:\\.|[^"\\])*"/g, '"value":"[redacted]"')
      : arg
  )));
}

export class AndroidTvClient extends EventEmitter {
  constructor(host, {
    pairingPort = 6467,
    remotePort = 6466,
    serviceName = 'Pocket Remote',
    cert = null,
    postPairingDelayMs = 500,
  } = {}) {
    super();
    this.host = host;
    this.pairingPort = pairingPort;
    this.remotePort = remotePort;
    this.serviceName = serviceName;
    this.postPairingDelayMs = postPairingDelayMs;
    this.cert = cert?.key && cert?.cert ? { key: cert.key, cert: cert.cert } : null;

    this.pairingSocket = null;
    this.remoteSocket = null;
    this.destroyed = false;
    this.remoteReady = false;
    this.secureConnected = false;
  }

  getCertificate() {
    return this.cert ? { key: this.cert.key, cert: this.cert.cert } : null;
  }

  isWritable() {
    return Boolean(
      !this.destroyed
      && this.remoteSocket
      && !this.remoteSocket.destroyed
      && this.remoteSocket.writable,
    );
  }

  async start() {
    if (this.destroyed) return false;

    let justPaired = false;
    if (!this.cert) {
      this.cert = generateClientCertificate({ commonName: this.serviceName });
      const paired = await this.#runPairing();
      if (!paired || this.destroyed) return false;
      justPaired = true;
    }

    if (justPaired && this.postPairingDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.postPairingDelayMs));
      if (this.destroyed) return false;
    }

    return this.#connectRemote();
  }

  sendCode(code) {
    if (!this.pairingSocket || this.pairingSocket.destroyed) return false;

    const secret = computePairingSecret(
      this.pairingSocket.getCertificate(),
      this.pairingSocket.getPeerCertificate(),
      code,
    );
    if (!secret) {
      this.pairingSocket.destroy(new Error('Invalid pairing code.'));
      return false;
    }

    this.pairingSocket.write(encodePairingSecret(secret));
    return true;
  }

  sendPower() {
    return this.sendKey(RemoteKeyCode.KEYCODE_POWER, RemoteDirection.SHORT);
  }

  sendKey(keyCode, direction = RemoteDirection.SHORT) {
    if (!this.isWritable()) throw new Error('Chromecast socket is not writable.');
    this.remoteSocket.write(encodeRemoteKeyInject(keyCode, direction));
  }

  sendImeText(text, counters = {}) {
    if (!this.isWritable()) throw new Error('Chromecast socket is not writable.');
    this.remoteSocket.write(encodeRemoteImeBatchEdit(text, counters));
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.remoteReady = false;

    if (this.pairingSocket) {
      this.pairingSocket.removeAllListeners();
      this.pairingSocket.destroy();
      this.pairingSocket = null;
    }
    if (this.remoteSocket) {
      this.remoteSocket.removeAllListeners();
      this.remoteSocket.destroy();
      this.remoteSocket = null;
    }
  }

  #runPairing() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let lastError = null;

      const finish = (err, ok) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(ok);
      };

      const socket = tls.connect({
        host: this.host,
        port: this.pairingPort,
        key: this.cert.key,
        cert: this.cert.cert,
        rejectUnauthorized: false,
      });
      this.pairingSocket = socket;
      socket.setNoDelay(true);

      const decoder = createFrameDecoder((frame) => {
        if (this.destroyed) return;
        let message;
        try {
          message = decodePairingMessage(frame);
        } catch (error) {
          socket.destroy(error);
          return;
        }

        debugLog('Pairing receive:', redactDebugPayload(message));

        if (message.status !== PairingStatus.STATUS_OK) {
          socket.destroy(new Error(`TV rejected pairing (status ${message.status}).`));
          return;
        }

        if (message.pairingRequestAck) {
          socket.write(encodePairingOption());
        } else if (message.pairingOption) {
          socket.write(encodePairingConfiguration());
        } else if (message.pairingConfigurationAck) {
          this.emit('secret');
        } else if (message.pairingSecretAck) {
          // The acknowledgement completes pairing. Some TVs leave the TLS
          // connection open until the client disconnects.
          finish(null, true);
          socket.destroy();
        }
      }, {
        onError: (error) => socket.destroy(error),
      });

      socket.on('secureConnect', () => {
        if (this.destroyed) return;
        debugLog(this.host, 'Pairing TLS connected');
        socket.write(encodePairingRequest(this.serviceName, this.serviceName));
      });

      socket.on('data', (chunk) => decoder.push(chunk));

      socket.on('error', (error) => {
        lastError = error;
      });

      socket.on('close', () => {
        if (this.pairingSocket === socket) this.pairingSocket = null;
        if (this.destroyed) return finish(null, false);
        if (lastError) return finish(lastError);
        return finish(null, false);
      });
    });
  }

  #connectRemote() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let lastError = null;
      this.secureConnected = false;

      const finish = (err, ok) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve(ok);
      };

      const socket = tls.connect({
        host: this.host,
        port: this.remotePort,
        key: this.cert.key,
        cert: this.cert.cert,
        rejectUnauthorized: false,
      });
      this.remoteSocket = socket;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 10_000);

      const decoder = createFrameDecoder((frame) => {
        if (this.destroyed || this.remoteSocket !== socket) return;
        this.emit('activity');

        let message;
        try {
          message = decodeRemoteMessage(frame);
        } catch (error) {
          debugLog('Ignored malformed remote frame:', error.message);
          return;
        }

        if (!message.remotePingRequest) {
          debugLog(this.host, 'Receive:', redactDebugPayload(message));
        }

        if (message.remotePingRequest) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeRemotePingResponse(message.remotePingRequest.val1));
          }
          return;
        }

        if (message.remoteConfigure) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeRemoteConfigure({ features: ACTIVE_REMOTE_FEATURES }));
          }
          if (!this.remoteReady) {
            this.remoteReady = true;
            this.emit('ready');
          }
        } else if (message.remoteSetActive) {
          if (!socket.destroyed && socket.writable) {
            socket.write(encodeRemoteSetActive(ACTIVE_REMOTE_FEATURES));
          }
        } else if (message.remoteStart) {
          this.emit('powered', message.remoteStart.started);
        } else if (message.remoteSetVolumeLevel) {
          this.emit('volume', message.remoteSetVolumeLevel);
        } else if (message.remoteError) {
          this.emit('error', new Error('Chromecast returned a protocol error.'));
        }

        const imeUpdate = extractImeState(message);
        if (imeUpdate) this.emit('ime', imeUpdate);
      }, {
        onError: (error) => {
          debugLog('Remote framing error:', error.message);
          socket.destroy(error);
        },
      });

      socket.on('secureConnect', () => {
        if (this.destroyed) return;
        this.secureConnected = true;
        this.emit('activity');
        debugLog(this.host, 'Remote TLS connected');
        finish(null, true);
      });

      socket.on('data', (chunk) => decoder.push(chunk));

      socket.on('error', (error) => {
        lastError = error;
        if (this.destroyed) return;
        const certRejected = !this.secureConnected && (
          TLS_CERT_REJECT_CODES.has(error.code)
          || /alert.*(certificate|unknown ca|access denied)/i.test(error.message || '')
        );
        if (certRejected) {
          this.emit('authRejected', error);
        }
        if (settled) {
          this.emit('error', error);
        }
      });

      socket.on('close', () => {
        if (this.remoteSocket === socket) this.remoteSocket = null;
        if (this.destroyed) return finish(null, false);

        if (!settled) {
          const handshakeReset = !this.secureConnected && lastError?.code === 'ECONNRESET';
          if (handshakeReset) this.emit('handshakeReset', lastError);
          return finish(lastError || new Error('Chromecast closed connection during handshake.'));
        }

        this.emit('close', { error: lastError, wasReady: this.remoteReady });
      });
    });
  }
}
