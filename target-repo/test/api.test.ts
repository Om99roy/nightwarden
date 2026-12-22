import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

describe('sample API', () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    server = createServer(createApp());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    if (server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('returns a healthy status', async () => {
    const response = await fetch(`${baseUrl}/health`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });

  it('returns the dependency list', async () => {
    const response = await fetch(`${baseUrl}/api/dependencies`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { dependencies: [] });
  });

  it('accepts a valid package check', async () => {
    const response = await fetch(`${baseUrl}/api/dependencies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'express' })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { name: 'express', status: 'queued' });
  });

  it('rejects an empty package name', async () => {
    const response = await fetch(`${baseUrl}/api/dependencies/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '' })
    });
    assert.equal(response.status, 400);
  });
});
