'use strict';

require('dotenv').config();

const path = require('path');
const express = require('express');
const { config, validate } = require('./src/config');
const { buildRouter } = require('./src/routes');
const { getStore } = require('./src/store');
const { startBounceScanner } = require('./src/bounces');
const { closeTransport } = require('./src/mailer');
const { createRateLimiter } = require('./src/ratelimit');

// Content-Security-Policy. The frontend is fully self-hosted (SheetJS is
// vendored under /public/vendor), so scripts, styles and connections are all
// 'self'. 'unsafe-inline' is needed only for inline style attributes and the
// sandboxed srcdoc preview iframe — never for scripts.
const CSP =
  "default-src 'self'; " +
  "script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; " +
  "font-src 'self'; " +
  "connect-src 'self'; " +
  "frame-src 'self'; " +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  "form-action 'self'; " +
  "frame-ancestors 'none'";

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Railway / Vercel / Render sit behind a proxy

  // Security headers on every response. HSTS only bites over HTTPS (browsers
  // ignore it on plain-HTTP localhost), so it is safe to always set.
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });

  // Volume cap on the whole API, keyed by client IP. Runs BEFORE body parsing
  // so a flood is rejected cheaply, which is the fix for the pre-auth
  // 8MB-JSON amplification. Generous enough for the UI's status polling and
  // batched sends.
  app.use('/api', createRateLimiter({ windowMs: 60_000, max: 300 }));

  // Body limits sized to each endpoint. Only campaign creation carries a
  // recipient list; every other endpoint (login included) needs a few bytes,
  // so oversized bodies to them are rejected at 64KB before allocation.
  // 4MB matches the ceiling serverless platforms (e.g. Vercel) enforce anyway.
  const smallJson = express.json({ limit: '64kb' });
  const largeJson = express.json({ limit: '4mb' });
  app.use((req, res, next) => {
    if (req.method === 'POST' && req.path === '/api/campaigns') return largeJson(req, res, next);
    return smallJson(req, res, next);
  });

  // The UI is same-origin, so no CORS is opened up: an API that can send mail
  // as you should not be callable from arbitrary websites.
  app.use('/api', buildRouter());

  app.use(
    express.static(path.join(__dirname, 'public'), {
      etag: true,
      maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
    })
  );

  app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint.' }));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    // Body-parser failures get precise, safe status codes instead of a 500.
    if (err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large.' });
    }
    if (err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body was not valid JSON.' });
    }
    console.error('[error]', err);
    // Do not leak internal error text in production — it can disclose stack,
    // driver, or host detail. Verbose only in development.
    const expose = process.env.NODE_ENV !== 'production';
    res.status(err.status || 500).json({
      error: expose ? 'Server error: ' + String(err.message || err).slice(0, 300) : 'Server error.',
    });
  });

  return app;
}

/** Resolves once the server is bound, or rejects with the listen error. */
function listenOnce(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port);
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

/**
 * Binds the configured port, or the next free one above it.
 *
 * Port 3000 in particular is claimed by half the dev tools in existence, and
 * a crash with EADDRINUSE tells a non-developer nothing. Moving up and saying
 * so loudly is more useful than dying.
 */
async function listenWithFallback(app, preferred, attempts = 12) {
  for (let port = preferred; port < preferred + attempts; port += 1) {
    try {
      const server = await listenOnce(app, port);
      if (port !== preferred) {
        console.warn(
          `\n[server] port ${preferred} is already used by another program — bound to ${port} instead.` +
            `\n[server] set PORT in .env to ${port} to make this permanent.`
        );
      }
      console.log(`\n  Email sender ready:  http://localhost:${port}\n`);
      return server;
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      console.warn(`[server] port ${port} is busy, trying ${port + 1}…`);
    }
  }
  throw new Error(
    `Ports ${preferred}–${preferred + attempts - 1} are all in use. Set PORT in .env to a free port.`
  );
}

async function start() {
  const { errors, warnings } = validate();
  for (const w of warnings) console.warn('[config] warning:', w);
  for (const e of errors) console.error('[config] problem:', e);
  if (errors.length) {
    // Still boot, so the browser can show the exact problem instead of the
    // user staring at a dead port.
    console.error('[config] starting anyway — the UI will report these problems.');
  }

  await getStore(); // fail fast on an unreachable database
  const app = createApp();

  const server = await listenWithFallback(app, config.port);

  const stopScanner = startBounceScanner();

  const shutdown = (signal) => async () => {
    console.log(`\n[server] ${signal} received, shutting down`);
    stopScanner();
    closeTransport();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 8000).unref();
  };
  process.on('SIGINT', shutdown('SIGINT'));
  process.on('SIGTERM', shutdown('SIGTERM'));
}

if (require.main === module) {
  start().catch((err) => {
    console.error('[server] failed to start:', err);
    process.exit(1);
  });
}

module.exports = { createApp };
