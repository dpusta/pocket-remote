import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { generateClientCertificate } from '../src/cert.js';

test('generates a valid self-signed RSA X.509v3 certificate usable for mutual TLS', async () => {
  const { cert, key } = generateClientCertificate({ commonName: 'Pocket Remote Test' });

  const x509 = new crypto.X509Certificate(cert);
  assert.match(x509.subject, /CN=Pocket Remote Test/);
  assert.equal(x509.verify(x509.publicKey), true);
  assert.equal(x509.checkPrivateKey(crypto.createPrivateKey(key)), true);

  const serverCert = generateClientCertificate({ commonName: 'Mock TV' });

  const server = tls.createServer({
    key: serverCert.key,
    cert: serverCert.cert,
    requestCert: true,
    rejectUnauthorized: false,
  }, (socket) => {
    const peer = socket.getPeerCertificate();
    assert.ok(peer.modulus);
    assert.ok(peer.exponent);
    socket.end('pong');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const received = await new Promise((resolve, reject) => {
    const chunks = [];
    const client = tls.connect({
      host: '127.0.0.1',
      port,
      key,
      cert,
      rejectUnauthorized: false,
    });
    client.on('data', (chunk) => chunks.push(chunk));
    client.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    client.on('error', reject);
  });

  server.close();
  assert.equal(received, 'pong');
});
