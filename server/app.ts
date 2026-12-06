import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import path from 'node:path';
import { createApiRouter, createPortalServices, type PortalServices } from './routes/api.ts';

export function createBackendApp(
  overrideConfig?: Parameters<typeof createPortalServices>[0]
): { app: Express; services: PortalServices } {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin');
    next();
  });

  app.use(express.json({ limit: '64kb' }));

  const services = createPortalServices(overrideConfig);
  app.use('/api', createApiRouter(services));

  // Explicit 404 for unknown API paths so SPA fallback never masks API mistakes
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  return { app, services };
}

export function attachStaticFallback(app: Express, distDir: string): void {
  app.use(express.static(distDir));
  app.get('/{*splat}', (_req: Request, res: Response) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
}
