/**
 * Vercel serverless entry for every /api/* route (webhook + /api/whatsapp/*).
 * Mounts the SAME router the Express server uses, so there is one implementation to maintain.
 */
import express from 'express';
import { createApiRouter, jsonBodyParser } from '../src/server/whatsappRouter';

const app = express();
app.disable('x-powered-by');

// jsonBodyParser keeps `req.rawBody` for X-Hub-Signature-256 verification.
app.use('/api', jsonBodyParser, express.urlencoded({ extended: true }), createApiRouter());
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

export default app;

// Hand Express the untouched request stream so the raw body is available for the HMAC check.
export const config = { api: { bodyParser: false } };
