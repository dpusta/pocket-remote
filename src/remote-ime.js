import { createFrameDecoder } from './proto.js';
import {
  decodeRemoteMessage,
  encodeRemoteImeBatchEdit,
  extractImeState,
} from './remote-protocol.js';

export function createImeTextMessage(text, counters = {}) {
  return encodeRemoteImeBatchEdit(text, counters);
}

export function createImeStateDecoder(onState, options = {}) {
  return createFrameDecoder((frame) => {
    try {
      const update = extractImeState(decodeRemoteMessage(frame));
      if (update) onState(update);
    } catch {
      // Ignore unrelated or malformed remote frames.
    }
  }, options);
}
