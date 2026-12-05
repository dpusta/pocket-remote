import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameDecoder, decodeVarint, encodeVarint, frameMessage } from '../src/proto.js';

test('encodes and decodes varints across multi-byte boundaries', () => {
  for (const value of [0, 1, 127, 128, 615, 16383, 16384, 65535]) {
    const encoded = encodeVarint(value);
    const decoded = decodeVarint(encoded, 0);
    assert.equal(decoded.value, value);
    assert.equal(decoded.nextOffset, encoded.length);
  }
});

test('handles coalesced, arbitrarily split, and >127-byte frames', () => {
  const received = [];
  const decoder = createFrameDecoder((frame) => received.push(Buffer.from(frame)));

  const small = Buffer.from('hello');
  const large = Buffer.alloc(320, 0x5a);
  const third = Buffer.from('world');

  const combined = Buffer.concat([frameMessage(small), frameMessage(large), frameMessage(third)]);

  // Feed 1 byte at a time for first part, then a coalesced chunk for the rest
  for (let i = 0; i < 12; i += 1) {
    decoder.push(combined.subarray(i, i + 1));
  }
  decoder.push(combined.subarray(12));

  assert.equal(received.length, 3);
  assert.deepEqual(received[0], small);
  assert.deepEqual(received[1], large);
  assert.deepEqual(received[2], third);
});

test('rejects frames exceeding maxFrameSize without leaking memory', () => {
  let errorSeen = null;
  const frames = [];
  const decoder = createFrameDecoder(
    (frame) => frames.push(frame),
    { maxFrameSize: 64, onError: (err) => { errorSeen = err; } },
  );

  decoder.push(Buffer.concat([encodeVarint(1024), Buffer.alloc(16)]));
  assert.ok(errorSeen instanceof RangeError);
  assert.equal(frames.length, 0);

  // Decoder recovers cleanly for subsequent valid frames
  decoder.push(frameMessage(Buffer.from('ok')));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].toString('utf8'), 'ok');
});
