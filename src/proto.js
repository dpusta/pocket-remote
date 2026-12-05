const WIRE_VARINT = 0;
const WIRE_64BIT = 1;
const WIRE_BYTES = 2;
const WIRE_32BIT = 5;

const DEFAULT_MAX_FRAME_SIZE = 65_536;

export function encodeVarint(value) {
  let num = BigInt(value);
  if (num < 0n) num = BigInt.asUintN(64, num);
  const bytes = [];
  do {
    let byte = Number(num & 0x7fn);
    num >>= 7n;
    if (num !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (num !== 0n);
  return Buffer.from(bytes);
}

export function decodeVarint(buffer, offset = 0) {
  let result = 0n;
  let shift = 0n;
  const limit = Math.min(buffer.length, offset + 10);
  for (let index = offset; index < limit; index += 1) {
    const byte = buffer[index];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: Number(BigInt.asIntN(32, result)), raw: result, nextOffset: index + 1 };
    }
    shift += 7n;
  }
  if (limit - offset === 10) throw new RangeError('Malformed protobuf varint');
  return null;
}

export function fieldVarint(fieldNumber, value) {
  if (!value) return Buffer.alloc(0);
  const intValue = typeof value === 'boolean' ? 1 : value;
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | WIRE_VARINT),
    encodeVarint(intValue),
  ]);
}

export function fieldBytes(fieldNumber, data) {
  if (!data || data.length === 0) return Buffer.alloc(0);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | WIRE_BYTES),
    encodeVarint(buf.length),
    buf,
  ]);
}

export function fieldString(fieldNumber, value) {
  if (!value) return Buffer.alloc(0);
  return fieldBytes(fieldNumber, Buffer.from(String(value), 'utf8'));
}

export function fieldMessage(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([
    encodeVarint((fieldNumber << 3) | WIRE_BYTES),
    encodeVarint(buf.length),
    buf,
  ]);
}

export function encodeMessage(parts) {
  return Buffer.concat(parts.filter((part) => part && part.length > 0));
}

export function parseFields(buffer) {
  const fields = [];
  let offset = 0;

  while (offset < buffer.length) {
    const tag = decodeVarint(buffer, offset);
    if (!tag) throw new RangeError('Truncated protobuf field tag');
    offset = tag.nextOffset;

    const rawTag = Number(tag.raw);
    const fieldNumber = rawTag >>> 3;
    const wireType = rawTag & 0x7;
    if (fieldNumber <= 0) throw new RangeError('Invalid protobuf field number');

    if (wireType === WIRE_VARINT) {
      const parsed = decodeVarint(buffer, offset);
      if (!parsed) throw new RangeError('Truncated protobuf varint');
      fields.push({ fieldNumber, wireType, value: parsed.value, raw: parsed.raw });
      offset = parsed.nextOffset;
    } else if (wireType === WIRE_64BIT) {
      if (offset + 8 > buffer.length) throw new RangeError('Truncated 64-bit protobuf field');
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + 8) });
      offset += 8;
    } else if (wireType === WIRE_BYTES) {
      const length = decodeVarint(buffer, offset);
      if (!length) throw new RangeError('Truncated length-delimited field length');
      const byteLength = Number(length.raw);
      offset = length.nextOffset;
      if (byteLength < 0 || offset + byteLength > buffer.length) {
        throw new RangeError('Truncated length-delimited protobuf field');
      }
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + byteLength) });
      offset += byteLength;
    } else if (wireType === WIRE_32BIT) {
      if (offset + 4 > buffer.length) throw new RangeError('Truncated 32-bit protobuf field');
      fields.push({ fieldNumber, wireType, value: buffer.subarray(offset, offset + 4) });
      offset += 4;
    } else {
      throw new RangeError(`Unsupported protobuf wire type: ${wireType}`);
    }
  }

  return fields;
}

export function frameMessage(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([encodeVarint(buf.length), buf]);
}

export function createFrameDecoder(onFrame, { maxFrameSize = DEFAULT_MAX_FRAME_SIZE, onError } = {}) {
  let pending = Buffer.alloc(0);

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      pending = pending.length === 0 ? incoming : Buffer.concat([pending, incoming]);

      let offset = 0;
      while (offset < pending.length) {
        let header;
        try {
          header = decodeVarint(pending, offset);
        } catch (error) {
          pending = Buffer.alloc(0);
          onError?.(error);
          return;
        }
        if (!header) break;

        const frameLength = Number(header.raw);
        if (!Number.isSafeInteger(frameLength) || frameLength < 0 || frameLength > maxFrameSize) {
          pending = Buffer.alloc(0);
          onError?.(new RangeError(`Frame size ${frameLength} exceeds limit ${maxFrameSize}`));
          return;
        }

        const frameStart = header.nextOffset;
        const frameEnd = frameStart + frameLength;
        if (frameEnd > pending.length) break;

        const frame = pending.subarray(frameStart, frameEnd);
        offset = frameEnd;
        onFrame(frame);
      }

      if (offset === pending.length) {
        pending = Buffer.alloc(0);
      } else if (offset > 0) {
        pending = Buffer.from(pending.subarray(offset));
      } else if (pending.length > maxFrameSize + 10) {
        pending = Buffer.alloc(0);
        onError?.(new RangeError(`Pending buffer exceeded limit ${maxFrameSize}`));
      }
    },

    reset() {
      pending = Buffer.alloc(0);
    },
  };
}
