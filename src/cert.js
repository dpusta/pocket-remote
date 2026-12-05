import crypto from 'node:crypto';

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  let value = length;
  while (value > 0) {
    bytes.unshift(value & 0xff);
    value >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLength(buf.length), buf]);
}

function derSequence(items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(buf) {
  let bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1] & 0x80) === 0) {
    bytes = bytes.subarray(1);
  }
  if (bytes[0] & 0x80) {
    bytes = Buffer.concat([Buffer.from([0x00]), bytes]);
  }
  return derTag(0x02, bytes);
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), buf]));
}

function derOid(oid) {
  const parts = oid.split('.').map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (let index = 2; index < parts.length; index += 1) {
    let value = parts[index];
    const encoded = [value & 0x7f];
    value >>= 7;
    while (value > 0) {
      encoded.unshift((value & 0x7f) | 0x80);
      value >>= 7;
    }
    bytes.push(...encoded);
  }
  return derTag(0x06, Buffer.from(bytes));
}

function derUtf8String(value) {
  return derTag(0x0c, Buffer.from(value, 'utf8'));
}

function derPrintableString(value) {
  return derTag(0x13, Buffer.from(value, 'ascii'));
}

function derTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getUTCFullYear();
  const body = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  if (year >= 1950 && year <= 2049) {
    return derTag(0x17, Buffer.from(`${pad(year % 100)}${body}`, 'ascii'));
  }
  return derTag(0x18, Buffer.from(`${year}${body}`, 'ascii'));
}

function derName(attributes) {
  return derSequence(attributes.map(([oid, value, printable]) => derSet([
    derSequence([
      derOid(oid),
      printable ? derPrintableString(value) : derUtf8String(value),
    ]),
  ])));
}

function toPem(label, der) {
  const base64 = der.toString('base64');
  const lines = base64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

const SHA256_WITH_RSA_OID = '1.2.840.113549.1.1.11';
const DER_NULL = Buffer.from([0x05, 0x00]);

export function generateClientCertificate({
  commonName = 'Pocket Remote',
  country = 'US',
  state = 'NA',
  locality = 'NA',
  organization = 'Pocket Remote',
  organizationalUnit = 'Remote',
} = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const serial = Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(19)]);
  const notBefore = new Date(Date.now() - 5 * 60_000);
  const notAfter = new Date(Date.UTC(2099, 0, 1, 0, 0, 0));

  const algorithmId = derSequence([derOid(SHA256_WITH_RSA_OID), DER_NULL]);
  const subject = derName([
    ['2.5.4.3', commonName, false],
    ['2.5.4.6', country, true],
    ['2.5.4.8', state, false],
    ['2.5.4.7', locality, false],
    ['2.5.4.10', organization, false],
    ['2.5.4.11', organizationalUnit, false],
  ]);

  const tbsCertificate = derSequence([
    derTag(0xa0, derInteger(Buffer.from([0x02]))), // v3
    derInteger(serial),
    algorithmId,
    subject,
    derSequence([derTime(notBefore), derTime(notAfter)]),
    subject,
    publicKey,
  ]);

  const signature = crypto.sign('sha256', tbsCertificate, privateKey);
  const certificateDer = derSequence([
    tbsCertificate,
    algorithmId,
    derBitString(signature),
  ]);

  return {
    cert: toPem('CERTIFICATE', certificateDer),
    key: privateKey,
  };
}
