import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { generateClientCertificate } from '../src/cert.js';
import { RemoteDirection, RemoteKeyCode } from '../src/keys.js';
import {
  createFrameDecoder,
  encodeMessage,
  fieldBytes,
  fieldMessage,
  fieldString,
  fieldVarint,
  frameMessage,
} from '../src/proto.js';
import { AndroidTvClient } from '../src/remote-client.js';
import {
  ACTIVE_REMOTE_FEATURES,
  PairingStatus,
  decodePairingMessage,
  decodeRemoteMessage,
} from '../src/remote-protocol.js';

function pairingReply(fieldNumber, inner = Buffer.alloc(0)) {
  return frameMessage(encodeMessage([
    fieldVarint(1, 2),
    fieldVarint(2, PairingStatus.STATUS_OK),
    fieldMessage(fieldNumber, inner),
  ]));
}

test('completes pairing when the TV leaves its pairing socket open, then handles remote frames', { timeout: 5000 }, async (t) => {
  const tvCert = generateClientCertificate({ commonName: 'Mock Den TV' });
  const codeSuffix = 'A1B2';
  let pairingCodeToEnter = null;
  let configuredFeatures = null;
  let activeFeatures = null;
  const pingReplies = [];
  const receivedKeys = [];
  const receivedImeTexts = [];

  const pairingSockets = new Set();
  const pairingServer = tls.createServer({
    allowHalfOpen: true,
    key: tvCert.key,
    cert: tvCert.cert,
    requestCert: true,
    rejectUnauthorized: false,
  }, (socket) => {
    pairingSockets.add(socket);
    socket.on('close', () => pairingSockets.delete(socket));
    const decoder = createFrameDecoder((frame) => {
      const msg = decodePairingMessage(frame);
      assert.equal(msg.protocolVersion, 2);
      assert.equal(msg.status, PairingStatus.STATUS_OK);

      // Walk through pairing stages
      if (!socket._stage) {
        socket._stage = 1;
        socket.write(pairingReply(11, fieldString(1, 'Mock Den TV')));
      } else if (socket._stage === 1) {
        socket._stage = 2;
        socket.write(pairingReply(20, Buffer.alloc(0)));
      } else if (socket._stage === 2) {
        socket._stage = 3;
        const serverCertObj = socket.getCertificate();
        const clientCertObj = socket.getPeerCertificate();
        const hexBuf = (h) => {
          const c = String(h).replace(/^0x/i, '');
          return Buffer.from(c.length % 2 ? `0${c}` : c, 'hex');
        };
        const hash = crypto.createHash('sha256')
          .update(hexBuf(clientCertObj.modulus))
          .update(hexBuf(clientCertObj.exponent))
          .update(hexBuf(serverCertObj.modulus))
          .update(hexBuf(serverCertObj.exponent))
          .update(Buffer.from(codeSuffix, 'hex'))
          .digest();
        pairingCodeToEnter = hash.subarray(0, 1).toString('hex').toUpperCase() + codeSuffix;
        socket.write(pairingReply(31, Buffer.alloc(0)));
      } else if (socket._stage === 3) {
        socket.write(pairingReply(41, fieldBytes(1, Buffer.alloc(32, 1))));
      }
    });
    socket.on('data', (chunk) => decoder.push(chunk));
  });

  const remoteSockets = new Set();
  const remoteServer = tls.createServer({
    key: tvCert.key,
    cert: tvCert.cert,
    requestCert: true,
    rejectUnauthorized: false,
  }, (socket) => {
    remoteSockets.add(socket);
    socket.on('close', () => remoteSockets.delete(socket));
    const decoder = createFrameDecoder((frame) => {
      const msg = decodeRemoteMessage(frame);
      if (msg.remoteConfigure) {
        configuredFeatures = msg.remoteConfigure.code1;
        // Send coalesced remoteSetActive + remotePingRequest + remoteStart + large IME status (>127 bytes!)
        const longText = 'x'.repeat(160);
        const coalesced = Buffer.concat([
          frameMessage(fieldMessage(2, fieldVarint(1, 615))),
          frameMessage(fieldMessage(8, fieldVarint(1, 77))),
          frameMessage(fieldMessage(40, fieldVarint(1, 1))),
          frameMessage(fieldMessage(22, fieldMessage(2, encodeMessage([
            fieldVarint(1, 5),
            fieldString(2, longText),
            fieldVarint(3, 160),
            fieldVarint(4, 160),
          ])))),
        ]);
        socket.write(coalesced);
      } else if (msg.remoteSetActive) {
        activeFeatures = msg.remoteSetActive.active;
      } else if (msg.remotePingResponse) {
        pingReplies.push(msg.remotePingResponse.val1);
      } else if (msg.remoteKeyInject) {
        receivedKeys.push(msg.remoteKeyInject);
      } else if (msg.remoteImeBatchEdit) {
        receivedImeTexts.push(msg.remoteImeBatchEdit.editInfo[0].textFieldStatus.value);
      }
    });
    socket.on('data', (chunk) => decoder.push(chunk));
    // Initiate configure
    socket.write(frameMessage(fieldMessage(1, fieldVarint(1, 615))));
  });

  await new Promise((resolve) => pairingServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));

  const client = new AndroidTvClient('127.0.0.1', {
    pairingPort: pairingServer.address().port,
    remotePort: remoteServer.address().port,
    postPairingDelayMs: 10,
  });

  t.after(() => {
    client.destroy();
    for (const socket of [...pairingSockets, ...remoteSockets]) socket.destroy();
    pairingServer.close();
    remoteServer.close();
  });

  let poweredState = null;
  let lastIme = null;
  const readyPromise = new Promise((resolve) => client.once('ready', resolve));
  const imePromise = new Promise((resolve) => client.on('ime', (update) => {
    lastIme = update;
    resolve(update);
  }));

  client.on('secret', () => {
    assert.ok(pairingCodeToEnter);
    assert.equal(client.sendCode(pairingCodeToEnter), true);
  });
  client.on('powered', (val) => { poweredState = val; });

  await client.start();
  await readyPromise;
  await imePromise;

  client.sendKey(RemoteKeyCode.KEYCODE_DPAD_DOWN, RemoteDirection.SHORT);
  client.sendImeText('secret-pass', { imeCounter: 1, fieldCounter: 2, start: 0, end: 0 });

  await new Promise((resolve) => setTimeout(resolve, 60));

  assert.equal(configuredFeatures, ACTIVE_REMOTE_FEATURES);
  assert.equal(activeFeatures, ACTIVE_REMOTE_FEATURES);
  assert.deepEqual(pingReplies, [77]);
  assert.equal(poweredState, true);
  assert.equal(lastIme.value.length, 160);
  assert.deepEqual(receivedKeys, [{ keyCode: RemoteKeyCode.KEYCODE_DPAD_DOWN, direction: RemoteDirection.SHORT }]);
  assert.deepEqual(receivedImeTexts, ['secret-pass']);

});
