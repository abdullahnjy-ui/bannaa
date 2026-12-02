// src/app.js
// بناء تطبيق Express. منفصل عن server.js حتى يُستورد في الاختبارات
// بدون فتح منفذ أو اتصال بقاعدة البيانات.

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
const usage = require('./domain/usage');

/**
 * @param {object} [options]
 * @param {boolean} [options.serveStatic] اجعلها false إذا كانت واجهتك الحالية
 *        هي التي تخدم الصفحات، وتريد هذا الكود كواجهة برمجية فقط.
 */
function createApp({ serveStatic = true } = {}) {
  const app = express();

  // Render ينهي TLS عند الوسيط. بدون هذا يكون req.protocol = "http"
  // (فتُبنى روابط تأكيد خاطئة) و req.ip عنوان الوسيط (فتنكسر حدود الطلبات).
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
          imgSrc: ["'self'", 'data:', 'https:'],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use(
    cors({
      origin: config.cors.origins.length > 0 ? config.cors.origins : true,
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    })
  );

  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));
  app.use(cookieParser());

  // فحص الصحة — قبل المصادقة وحدود الطلبات
  app.get('/health', (_req, res) =>
    res.status(200).json({
      status: 'ok',
      db: dbStatus(),
      env: config.env,
      uptimeSeconds: Math.round(process.uptime()),
      // أي بُعد هنا يعني حداً غير مفروض فعلياً
      unenforcedLimits: usage.missing(),
      timestamp: new Date().toISOString(),
    })
  );

  app.get('/api/health', (_req, res) => ok(res, { data: { status: 'ok', db: dbStatus() } }));

  app.use('/api', api);

  // صفحات روابط البريد (مثل /verify-email) — يجب أن تبقى على الجذر
  app.use('/', pagesRouter);

  if (serveStatic) {
    app.use(
      express.static(path.join(__dirname, '..', 'public'), {
        extensions: ['html'],
        maxAge: config.isProd ? '1h' : 0,
      })
    );

    app.get('/login', (_req, res) => res.redirect('/login.html'));
    app.get('/admin', (_req, res) => res.redirect('/admin.html'));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = createApp;
