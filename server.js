// server.js — نقطة الدخول
//
// ★ هنا تربط نظام الاشتراكات بقاعدة بياناتك الحالية.
//   ابحث عن قسم "ربط عدّادات الاستهلاك" أدناه.

const config = require('./src/config/env');
const { connectDB, disconnectDB } = require('./src/config/db');
const createApp = require('./src/app');
const usage = require('./src/domain/usage');

let server = null;

// ===========================================================================
// ربط عدّادات الاستهلاك  ← عدّل هذا القسم
//
// النظام لا يعرف أسماء مجموعاتك. سجّل هنا دالة لكل بُعد تريد فرض حده.
// أي بُعد لا تُسجّله يُحتسب صفراً، أي أن حده لن يُفرض — و `/health` و
// `npm run verify` يخبرانك بأي بُعد ناقص.
//
// مثال (فُكّ التعليق وعدّل أسماء النماذج والحقول لتطابق منصتك):
//
//   const App = require('./src/models/App');
//   const Generation = require('./src/models/Generation');
//
//   usage.register({
//     apps: (userId) => App.countDocuments({ owner: userId, deleted: { $ne: true } }),
//
//     aiCallsPerMonth: (userId) => Generation.countDocuments({
//       user: userId,
//       createdAt: { $gte: usage.startOfMonth() },
//     }),
//
//     deploymentsPerMonth: (userId) => App.countDocuments({
//       owner: userId,
//       lastDeployedAt: { $gte: usage.startOfMonth() },
//     }),
//
//     teamMembers: async (userId) => {
//       const apps = await App.find({ owner: userId }).select('collaborators').lean();
//       return apps.reduce((max, a) => Math.max(max, (a.collaborators || []).length), 0);
//     },
//   });
// ===========================================================================

function registerUsageCounters() {
  // لا شيء مُسجَّل بعد — راجع التعليق أعلاه.
  const missing = usage.missing();
  if (missing.length > 0) {
    console.warn(
      '\n⚠️  حدود غير مفروضة فعلياً (لا يوجد عدّاد مُسجَّل): ' +
        missing.join(', ') +
        '\n   عدّل قسم "ربط عدّادات الاستهلاك" في server.js لربطها بنماذجك.\n'
    );
  }
}

async function start() {
  try {
    console.log(`\n🧩 ${config.app.nameAr} — نظام الحسابات والاشتراكات`);
    console.log(`   البيئة: ${config.env}`);
    console.log(`   BASE_URL: ${config.baseUrl}`);

    await connectDB();
    registerUsageCounters();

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
// إيقاف نظيف — Render يرسل SIGTERM عند كل نشر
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

process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});

process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  shutdown('uncaughtException');
});

start();

module.exports = { start, shutdown, registerUsageCounters };
