import { createServer } from 'node:http';
import { createApp } from './app.js';

const port = Number(process.env.PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer from 1 to 65535');
}

const server = createServer(createApp());
server.listen(port, '127.0.0.1', () => {
  console.log(`Sample API listening on 127.0.0.1:${port}`);
});
