// server.js — entry point
// Boots the database first, then starts listening, so the service never
// accepts traffic it cannot serve.

const config = require('./src/config/env');
const { connectDB, disconnectDB } = require('./src/config/db');
const createApp = require('./src/app');

let server = null;

async function start() {
  try {
    console.log(`\n🏗️  ${config.app.nameAr} — بدء التشغيل`);
    console.log(`   البيئة: ${config.env}`);
    console.log(`   BASE_URL: ${config.baseUrl}`);

    await connectDB();

    const app = createApp();

    server = app.listen(config.port, '0.0.0.0', () => {
      console.log(`🚀 الخادم يعمل على المنفذ ${config.port}`);
      console.log(`   الصحة: ${config.baseUrl}/health`);
      console.log(`   الواجهة البرمجية: ${config.baseUrl}/api\n`);
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`❌ المنفذ ${config.port} مستخدم بالفعل.`);
      } else {
        console.error('❌ خطأ في الخادم:', err.message);
      }
      process.exit(1);
    });
  } catch (err) {
    console.error('❌ فشل بدء التشغيل:', err.message);
    if (!config.isProd) console.error(err.stack);
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// Graceful shutdown — Render sends SIGTERM on deploy and on scale-down.
// ---------------------------------------------------------------------------

async function shutdown(signal) {
  console.log(`\n${signal} received — shutting down...`);

  const forceExit = setTimeout(() => {
    console.error('Shutdown took too long; forcing exit.');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  try {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      console.log('   HTTP server closed.');
    }
    await disconnectDB();
    console.log('   Database connection closed.');
    clearTimeout(forceExit);
    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', err.message);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Log instead of dying silently — Render's log is the only window into this.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  // An uncaught exception leaves the process in an unknown state; exiting
  // lets Render restart it cleanly.
  shutdown('uncaughtException');
});

start();

module.exports = { start, shutdown };
