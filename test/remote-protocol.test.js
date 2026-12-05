import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RemoteDirection, RemoteKeyCode } from '../src/keys.js';
import { decodeVarint } from '../src/proto.js';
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
  encodeRemoteKeyInject,
  encodeRemotePingResponse,
  encodeRemoteSetActive,
} from '../src/remote-protocol.js';

function unframe(framed) {
  const header = decodeVarint(framed, 0);
  return framed.subarray(header.nextOffset, header.nextOffset + Number(header.raw));
}

test('negotiates the maintained Android TV remote feature mask', () => {
  const configure = decodeRemoteMessage(unframe(encodeRemoteConfigure()));
  const active = decodeRemoteMessage(unframe(encodeRemoteSetActive()));

  assert.equal(ACTIVE_REMOTE_FEATURES, 615);
  assert.equal(configure.remoteConfigure.code1, ACTIVE_REMOTE_FEATURES);
  assert.equal(active.remoteSetActive.active, ACTIVE_REMOTE_FEATURES);
});

test('encodes and decodes remote key inject and ping response including zero val1', () => {
  const keyMsg = decodeRemoteMessage(unframe(
    encodeRemoteKeyInject(RemoteKeyCode.KEYCODE_DPAD_UP, RemoteDirection.SHORT),
  ));
  assert.deepEqual(keyMsg.remoteKeyInject, {
    keyCode: RemoteKeyCode.KEYCODE_DPAD_UP,
    direction: RemoteDirection.SHORT,
  });

  const pingZero = decodeRemoteMessage(unframe(encodeRemotePingResponse(0)));
  assert.deepEqual(pingZero.remotePingResponse, { val1: 0 });

  const pingNonZero = decodeRemoteMessage(unframe(encodeRemotePingResponse(42)));
  assert.deepEqual(pingNonZero.remotePingResponse, { val1: 42 });
});

test('encodes pairing envelopes with protocol version 2 and STATUS_OK', () => {
  for (const framed of [
    encodePairingRequest('Pocket Remote'),
    encodePairingOption(),
    encodePairingConfiguration(),
    encodePairingSecret(Buffer.alloc(32, 0xab)),
  ]) {
    const parsed = decodePairingMessage(unframe(framed));
    assert.equal(parsed.protocolVersion, 2);
    assert.equal(parsed.status, PairingStatus.STATUS_OK);
  }
});

test('computes and verifies Android TV pairing secret SHA-256 hash', () => {
  const clientCert = { modulus: 'AABBCCDD', exponent: '0x10001' };
  const serverCert = { modulus: '11223344', exponent: '0x10001' };
  const suffix = 'BEEF';

  const expected = crypto.createHash('sha256')
    .update(Buffer.from('AABBCCDD', 'hex'))
    .update(Buffer.from('010001', 'hex'))
    .update(Buffer.from('11223344', 'hex'))
    .update(Buffer.from('010001', 'hex'))
    .update(Buffer.from(suffix, 'hex'))
    .digest();

  const validCode = expected.subarray(0, 1).toString('hex').toUpperCase() + suffix;
  const wrongPrefix = ((expected[0] + 1) & 0xff).toString(16).padStart(2, '0').toUpperCase() + suffix;

  assert.deepEqual(computePairingSecret(clientCert, serverCert, validCode), expected);
  assert.equal(computePairingSecret(clientCert, serverCert, wrongPrefix), null);
});
