import express from 'express';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '8kb' }));

  app.get('/health', (_request, response) => {
    response.status(200).json({ status: 'ok' });
  });

  app.get('/api/dependencies', (_request, response) => {
    response.status(200).json({ dependencies: [] });
  });

  app.post('/api/dependencies/check', (request, response) => {
    const name = request.body?.name;
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 214) {
      response.status(400).json({ error: 'A valid package name is required' });
      return;
    }
    response.status(200).json({ name: name.trim(), status: 'queued' });
  });

  return app;
}
