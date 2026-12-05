import crypto from 'node:crypto';
import { RemoteDirection } from './keys.js';
import {
  encodeMessage,
  fieldBytes,
  fieldMessage,
  fieldString,
  fieldVarint,
  frameMessage,
  parseFields,
} from './proto.js';

// PING | KEY | IME | POWER | VOLUME | APP_LINK
export const ACTIVE_REMOTE_FEATURES = 615;

export const PairingStatus = Object.freeze({
  UNKNOWN: 0,
  STATUS_OK: 200,
  STATUS_ERROR: 400,
  STATUS_BAD_CONFIGURATION: 401,
  STATUS_BAD_SECRET: 402,
});

const ROLE_TYPE_INPUT = 1;
const ENCODING_TYPE_HEXADECIMAL = 3;

function encodePairingEnvelope(payloadFieldNumber, innerPayload) {
  return frameMessage(encodeMessage([
    fieldVarint(1, 2), // protocol_version = 2
    fieldVarint(2, PairingStatus.STATUS_OK),
    fieldMessage(payloadFieldNumber, innerPayload),
  ]));
}

export function encodePairingRequest(serviceName, clientName = 'Pocket Remote') {
  return encodePairingEnvelope(10, encodeMessage([
    fieldString(1, serviceName),
    fieldString(2, clientName),
  ]));
}

export function encodePairingOption() {
  const encoding = encodeMessage([
    fieldVarint(1, ENCODING_TYPE_HEXADECIMAL),
    fieldVarint(2, 6),
  ]);
  return encodePairingEnvelope(20, encodeMessage([
    fieldMessage(1, encoding), // input_encodings
    fieldVarint(3, ROLE_TYPE_INPUT), // preferred_role
  ]));
}

export function encodePairingConfiguration() {
  const encoding = encodeMessage([
    fieldVarint(1, ENCODING_TYPE_HEXADECIMAL),
    fieldVarint(2, 6),
  ]);
  return encodePairingEnvelope(30, encodeMessage([
    fieldMessage(1, encoding),
    fieldVarint(2, ROLE_TYPE_INPUT),
  ]));
}

export function encodePairingSecret(secretBuffer) {
  return encodePairingEnvelope(40, encodeMessage([
    fieldBytes(1, secretBuffer),
  ]));
}

export function decodePairingMessage(payload) {
  const result = {
    protocolVersion: 0,
    status: 0,
  };

  for (const field of parseFields(payload)) {
    if (field.fieldNumber === 1) result.protocolVersion = field.value;
    else if (field.fieldNumber === 2) result.status = field.value;
    else if (field.fieldNumber === 11) {
      let serverName = '';
      for (const sub of parseFields(field.value)) {
        if (sub.fieldNumber === 1) serverName = sub.value.toString('utf8');
      }
      result.pairingRequestAck = { serverName };
    } else if (field.fieldNumber === 20) {
      result.pairingOption = {};
    } else if (field.fieldNumber === 31) {
      result.pairingConfigurationAck = {};
    } else if (field.fieldNumber === 41) {
      let secret = Buffer.alloc(0);
      for (const sub of parseFields(field.value)) {
        if (sub.fieldNumber === 1) secret = Buffer.from(sub.value);
      }
      result.pairingSecretAck = { secret };
    }
  }

  return result;
}

function hexToBuffer(hex) {
  const cleaned = String(hex).replace(/^0x/i, '');
  const padded = cleaned.length % 2 === 1 ? `0${cleaned}` : cleaned;
  return Buffer.from(padded, 'hex');
}

export function computePairingSecret(clientCert, serverCert, code) {
  if (!clientCert?.modulus || !clientCert?.exponent || !serverCert?.modulus || !serverCert?.exponent) {
    return null;
  }

  const hash = crypto.createHash('sha256')
    .update(hexToBuffer(clientCert.modulus))
    .update(hexToBuffer(clientCert.exponent))
    .update(hexToBuffer(serverCert.modulus))
    .update(hexToBuffer(serverCert.exponent))
    .update(Buffer.from(code.slice(2), 'hex'))
    .digest();

  const expectedPrefix = parseInt(code.slice(0, 2), 16);
  if (hash[0] !== expectedPrefix) return null;
  return hash;
}

export function encodeRemoteConfigure({
  features = ACTIVE_REMOTE_FEATURES,
  model = 'Pocket Remote',
  vendor = 'Pocket Remote',
  packageName = 'pocket-remote',
  appVersion = '1.0.0',
} = {}) {
  const deviceInfo = encodeMessage([
    fieldString(1, model),
    fieldString(2, vendor),
    fieldVarint(3, 1),
    fieldString(4, '1'),
    fieldString(5, packageName),
    fieldString(6, appVersion),
  ]);
  const configure = encodeMessage([
    fieldVarint(1, features),
    fieldMessage(2, deviceInfo),
  ]);
  return frameMessage(encodeMessage([fieldMessage(1, configure)]));
}

export function encodeRemoteSetActive(features = ACTIVE_REMOTE_FEATURES) {
  return frameMessage(encodeMessage([
    fieldMessage(2, encodeMessage([fieldVarint(1, features)])),
  ]));
}

export function encodeRemotePingResponse(val1 = 0) {
  return frameMessage(encodeMessage([
    fieldMessage(9, encodeMessage([fieldVarint(1, val1)])),
  ]));
}

export function encodeRemoteKeyInject(keyCode, direction = RemoteDirection.SHORT) {
  return frameMessage(encodeMessage([
    fieldMessage(10, encodeMessage([
      fieldVarint(1, keyCode),
      fieldVarint(2, direction),
    ])),
  ]));
}

export function encodeRemoteImeBatchEdit(text, counters = {}) {
  const start = Number.isInteger(counters.start) ? counters.start : 0;
  const end = Number.isInteger(counters.end) ? counters.end : start;

  const imeObject = encodeMessage([
    fieldVarint(1, start),
    fieldVarint(2, end),
    fieldString(3, text),
  ]);
  const editInfo = encodeMessage([
    fieldVarint(1, 0),
    fieldMessage(2, imeObject),
  ]);
  const batchEdit = encodeMessage([
    fieldVarint(1, counters.imeCounter || 0),
    fieldVarint(2, counters.fieldCounter || 0),
    fieldMessage(3, editInfo),
  ]);

  return frameMessage(encodeMessage([fieldMessage(21, batchEdit)]));
}

function decodeTextFieldStatus(buffer) {
  const status = {
    counterField: 0,
    value: '',
    start: 0,
    end: 0,
    int5: 0,
    label: '',
  };
  for (const field of parseFields(buffer)) {
    if (field.fieldNumber === 1) status.counterField = field.value;
    else if (field.fieldNumber === 2) status.value = field.value.toString('utf8');
    else if (field.fieldNumber === 3) status.start = field.value;
    else if (field.fieldNumber === 4) status.end = field.value;
    else if (field.fieldNumber === 5) status.int5 = field.value;
    else if (field.fieldNumber === 6) status.label = field.value.toString('utf8');
  }
  return status;
}

function decodeImeBatchEdit(buffer) {
  const batch = {
    imeCounter: 0,
    fieldCounter: 0,
    editInfo: [],
  };
  for (const field of parseFields(buffer)) {
    if (field.fieldNumber === 1) batch.imeCounter = field.value;
    else if (field.fieldNumber === 2) batch.fieldCounter = field.value;
    else if (field.fieldNumber === 3) {
      const edit = { insert: 0, textFieldStatus: { start: 0, end: 0, value: '' } };
      for (const sub of parseFields(field.value)) {
        if (sub.fieldNumber === 1) edit.insert = sub.value;
        else if (sub.fieldNumber === 2) {
          for (const ime of parseFields(sub.value)) {
            if (ime.fieldNumber === 1) edit.textFieldStatus.start = ime.value;
            else if (ime.fieldNumber === 2) edit.textFieldStatus.end = ime.value;
            else if (ime.fieldNumber === 3) edit.textFieldStatus.value = ime.value.toString('utf8');
          }
        }
      }
      batch.editInfo.push(edit);
    }
  }
  return batch;
}

export function extractImeState(message) {
  const batch = message.remoteImeBatchEdit;
  const status = message.remoteImeShowRequest?.remoteTextFieldStatus
    || message.remoteImeKeyInject?.textFieldStatus;

  if (!batch && !status) return null;

  return {
    ...(batch && {
      imeCounter: batch.imeCounter,
      fieldCounter: batch.fieldCounter,
      insertedText: batch.editInfo.map((edit) => edit.textFieldStatus?.value || '').join(''),
      insertMode: batch.editInfo[0]?.insert,
      insertionStart: batch.editInfo[0]?.textFieldStatus?.start,
      insertionEnd: batch.editInfo[0]?.textFieldStatus?.end,
    }),
    ...(status && {
      counterField: status.counterField,
      value: status.value,
      start: status.start,
      end: status.end,
    }),
  };
}

export function decodeRemoteMessage(payload) {
  const message = {};

  for (const field of parseFields(payload)) {
    switch (field.fieldNumber) {
      case 1: {
        const configure = { code1: 0 };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) configure.code1 = sub.value;
        }
        message.remoteConfigure = configure;
        break;
      }
      case 2: {
        const setActive = { active: 0 };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) setActive.active = sub.value;
        }
        message.remoteSetActive = setActive;
        break;
      }
      case 3: {
        const remoteError = { value: false };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) remoteError.value = Boolean(sub.value);
        }
        message.remoteError = remoteError;
        break;
      }
      case 8: {
        const ping = { val1: 0, val2: 0 };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) ping.val1 = sub.value;
          else if (sub.fieldNumber === 2) ping.val2 = sub.value;
        }
        message.remotePingRequest = ping;
        break;
      }
      case 9: {
        const pong = { val1: 0 };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) pong.val1 = sub.value;
        }
        message.remotePingResponse = pong;
        break;
      }
      case 10: {
        const keyInject = { keyCode: 0, direction: 0 };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) keyInject.keyCode = sub.value;
          else if (sub.fieldNumber === 2) keyInject.direction = sub.value;
        }
        message.remoteKeyInject = keyInject;
        break;
      }
      case 20: {
        const keyInject = {};
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) {
            for (const app of parseFields(sub.value)) {
              if (app.fieldNumber === 12) keyInject.appPackage = app.value.toString('utf8');
            }
          } else if (sub.fieldNumber === 2) {
            keyInject.textFieldStatus = decodeTextFieldStatus(sub.value);
          }
        }
        message.remoteImeKeyInject = keyInject;
        break;
      }
      case 21: {
        message.remoteImeBatchEdit = decodeImeBatchEdit(field.value);
        break;
      }
      case 22: {
        const showReq = {};
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 2) showReq.remoteTextFieldStatus = decodeTextFieldStatus(sub.value);
        }
        message.remoteImeShowRequest = showReq;
        break;
      }
      case 40: {
        let started = false;
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 1) started = Boolean(sub.value);
        }
        message.remoteStart = { started };
        break;
      }
      case 50: {
        const volume = { level: 0, maximum: 0, muted: false };
        for (const sub of parseFields(field.value)) {
          if (sub.fieldNumber === 6) volume.maximum = sub.value;
          else if (sub.fieldNumber === 7) volume.level = sub.value;
          else if (sub.fieldNumber === 8) volume.muted = Boolean(sub.value);
        }
        message.remoteSetVolumeLevel = volume;
        break;
      }
      default:
        break;
    }
  }

  return message;
}
