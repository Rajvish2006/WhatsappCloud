import express from 'express';
import { createServer as createViteServer } from 'vite';
import path from 'path';
import dotenv from 'dotenv';
import { createApiRouter, jsonBodyParser } from './src/server/whatsappRouter';

// Load environment variables
dotenv.config();

const app = express();
// AI Studio dev server environment constraint: must always listen on port 3000
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.disable('x-powered-by');

// All API + webhook routes live in the shared router (also used by the Vercel function in api/[...path].ts).
// The JSON parser keeps `req.rawBody`, which the X-Hub-Signature-256 HMAC check needs.
app.use('/api', jsonBodyParser, express.urlencoded({ extended: true }), createApiRouter());

// Unknown /api/* paths must return JSON, never the SPA's index.html.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

async function startServer() {
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true' ? { port: 24679 } : false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`🚀 Webcraft WhatsApp Cloud API Server listening on http://${HOST}:${PORT}`);
    console.log(`📡 Meta Webhook Endpoint: http://${HOST}:${PORT}/api/webhooks/whatsapp`);
    if (!process.env.META_APP_SECRET) {
      console.warn('⚠️  META_APP_SECRET is not set - inbound webhooks cannot be signature-verified.');
    }
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
