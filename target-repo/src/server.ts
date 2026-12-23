import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';

export function parsePort(value: string | undefined = process.env.PORT): number {
  const port = Number(value ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('PORT must be an integer from 0 to 65535');
  }
  return port;
}

export function startServer(port = parsePort()): Server {
  const server = createServer(createApp());
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    const listeningPort = address && typeof address === 'object' ? address.port : port;
    console.log(`Sample API listening on 127.0.0.1:${listeningPort}`);
  });
  return server;
}
