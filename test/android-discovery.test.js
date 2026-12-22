import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverFile = fileURLToPath(new URL('../src/server.js', import.meta.url));

test('Android accepts discovered and manual TV addresses without switching an ongoing selection', async (t) => {
  const data = await mkdtemp(path.join(tmpdir(), 'pocket-remote-discovery-'));
  const child = spawn(process.execPath, [serverFile], {
    env: {
      ...process.env,
      BIND_HOST: '127.0.0.1',
      PORT: '0',
      POCKET_REMOTE_ANDROID: '1',
      POCKET_REMOTE_DATA_DIR: data,
      CHROMECAST_HOST: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(data, { recursive: true, force: true });
  });

  const baseUrl = await new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${errors}`)), 5_000);
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Server exited with code ${code}: ${errors}`));
    });
  });

  const status = await fetch(`${baseUrl}/api/status`).then((response) => response.json());
  assert.equal(status.phase, 'searching');
  assert.equal(status.manualDiscovery, true);

  async function reportDevice(body, expectedStatus = 202) {
    const response = await fetch(`${baseUrl}/api/device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expectedStatus);
    return response.json();
  }

  await reportDevice({ host: '192.168.1.999', manual: true }, 400);
  const discovered = await reportDevice({ host: '192.168.1.50', name: 'Living room' });
  assert.equal(discovered.phase, 'found');
  assert.deepEqual(discovered.device, { host: '192.168.1.50', name: 'Living room' });

  const other = await reportDevice({ host: '192.168.1.51', name: 'Bedroom' });
  assert.deepEqual(other.device, discovered.device);

  const manual = await reportDevice({ host: '192.168.1.52', manual: true });
  assert.equal(manual.phase, 'found');
  assert.equal(manual.device.host, '192.168.1.52');

  const announcement = await reportDevice({ host: '192.168.1.50', name: 'Living room' });
  assert.deepEqual(announcement.device, manual.device);
});
