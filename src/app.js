// src/app.js
// Builds the Express app. Kept separate from server.js so tests can import
// the app without opening a port or a database connection.

const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');

const config = require('./config/env');
const { dbStatus } = require('./config/db');
const { ok } = require('./utils/response');
const { errorHandler, notFoundHandler } = require('./middleware/errorHandler');
const { api, pagesRouter } = require('./routes');

function createApp() {
  const app = express();

  // Render terminates TLS at its proxy. Without this, req.protocol is "http"
  // (breaking the BASE_URL fallback) and req.ip is the proxy's address
  // (breaking rate limiting).
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // ----- Security headers -----
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          // The dashboard is server-less static HTML with inline handlers and
          // styles, and it loads the Tajawal font from Google Fonts.
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      // Allows the dashboard to be embedded in nothing, but keeps assets simple.
      crossOriginEmbedderPolicy: false,
    })
  );

  // ----- CORS -----
  app.use(
    cors({
      origin: config.cors.origins.length > 0 ? config.cors.origins : true,
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    })
  );

  // ----- Body parsing -----
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());

  // ----- Health check (before auth, before rate limiting) -----
  app.get('/health', (_req, res) =>
    res.status(200).json({
      status: 'ok',
      db: dbStatus(),
      env: config.env,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    })
  );

  app.get('/api/health', (_req, res) =>
    ok(res, { data: { status: 'ok', db: dbStatus() } })
  );

  // ----- API -----
  app.use('/api', api);

  // ----- Email-link landing pages (e.g. /verify-email) -----
  app.use('/', pagesRouter);

  // ----- Static dashboard -----
  app.use(
    express.static(path.join(__dirname, '..', 'public'), {
      extensions: ['html'],
      maxAge: config.isProd ? '1h' : 0,
    })
  );

  // Friendly aliases so /login and /dashboard work without the .html
  app.get('/login', (_req, res) => res.redirect('/login.html'));
  app.get('/dashboard', (_req, res) => res.redirect('/dashboard.html'));
  app.get('/admin', (_req, res) => res.redirect('/admin.html'));

  // ----- 404 + errors (must be last) -----
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = createApp;
