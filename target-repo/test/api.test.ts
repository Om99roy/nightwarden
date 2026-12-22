import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

async function run(): Promise<void> {
  const server: Server = createServer(createApp());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });
    const dependencies = await fetch(`${base}/api/dependencies`);
    assert.equal(dependencies.status, 200);
    assert.deepEqual(await dependencies.json(), { dependencies: [] });
    const accepted = await fetch(`${base}/api/dependencies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'express' })
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { name: 'express', status: 'queued' });
    const rejected = await fetch(`${base}/api/dependencies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '' })
    });
    assert.equal(rejected.status, 400);
  } finally {
    server.close();
    await once(server, 'close');
  }
  console.log('Sample API tests passed: health, list and package-check routes.');
}

await run();
