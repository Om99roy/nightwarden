import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { parsePort } from '../src/server.js';

describe('sample API', () => {
  let server: Server | undefined;
  let baseUrl: string;

  before(async () => {
    const previousPort = process.env.PORT;
    process.env.PORT = '0';
    let runningServer: Server;
    try {
      ({ server: runningServer } = await import('../src/main.js'));
    } finally {
      if (previousPort === undefined) delete process.env.PORT;
      else process.env.PORT = previousPort;
    }
    server = runningServer;
    if (runningServer.address() === null) await once(runningServer, 'listening');
    const address = runningServer.address();
    assert.ok(address && typeof address === 'object');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    const runningServer = server;
    if (runningServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        runningServer.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('uses port 3000 by default and rejects invalid ports', () => {
    assert.equal(parsePort(undefined), 3000);
    assert.throws(() => parsePort('not-a-port'), /PORT must be an integer/);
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
