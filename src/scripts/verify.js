// src/scripts/verify.js
// Preflight check: run this BEFORE deploying, and after changing env vars.
//
//   npm run verify
//
// It checks: required files, environment variables, that every module loads,
// that the Resend key looks right, and that the database is reachable.
// It never writes anything.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

let failures = 0;
let warnings = 0;

function ok(message) {
  console.log(`  \u001b[32m✓\u001b[0m ${message}`);
}
function warn(message) {
  console.log(`  \u001b[33m!\u001b[0m ${message}`);
  warnings += 1;
}
function fail(message) {
  console.log(`  \u001b[31m✗\u001b[0m ${message}`);
  failures += 1;
}
function section(title) {
  console.log(`\n\u001b[1m${title}\u001b[0m`);
}

// ---------------------------------------------------------------------------

function checkFiles() {
  section('1. الملفات المطلوبة');

  const required = [
    'server.js',
    'package.json',
    'src/app.js',
    'src/config/env.js',
    'src/config/db.js',
    'src/models/index.js',
    'src/routes/index.js',
    'src/utils/mailer.js',
    'public/index.html',
    'public/login.html',
    'public/dashboard.html',
    'public/css/app.css',
    'public/js/app.js',
  ];

  for (const file of required) {
    if (fs.existsSync(path.join(ROOT, file))) ok(file);
    else fail(`${file} مفقود`);
  }
}

function checkPackageJson() {
  section('2. package.json');

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  if (pkg.scripts?.start) ok(`سكربت التشغيل: ${pkg.scripts.start}`);
  else fail('لا يوجد سكربت "start" — Render يحتاجه للتشغيل');

  const needed = ['express', 'mongoose', 'resend', 'bcryptjs', 'jsonwebtoken', 'dotenv', 'cors', 'helmet', 'cookie-parser', 'express-rate-limit'];
  const declared = Object.keys(pkg.dependencies || {});

  for (const dep of needed) {
    if (declared.includes(dep)) ok(`الاعتماد: ${dep}`);
    else fail(`الاعتماد ${dep} غير موجود في dependencies`);
  }

  const nodeModules = fs.existsSync(path.join(ROOT, 'node_modules'));
  if (nodeModules) ok('node_modules موجود');
  else warn('node_modules غير موجود — نفّذ npm install');
}

/**
 * Loads .env without depending on dotenv — this script has to work BEFORE
 * `npm install`, since "a package is missing" is one of the things it reports.
 */
function loadEnvFile() {
  try {
    require('dotenv').config({ path: path.join(ROOT, '.env') });
    return 'dotenv';
  } catch {
    // Minimal parser: KEY=value, ignoring comments and blank lines.
    const envPath = path.join(ROOT, '.env');
    if (!fs.existsSync(envPath)) return 'none';

    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
    return 'fallback';
  }
}

function checkEnv() {
  section('3. متغيرات البيئة');

  const loader = loadEnvFile();
  if (loader === 'fallback') {
    warn('تم قراءة .env بقارئ مبسّط (dotenv غير مثبّت بعد)');
  } else if (loader === 'none') {
    warn('لا يوجد ملف .env محلي — على Render تُقرأ المتغيرات من لوحة الإعدادات');
  }

  const required = {
    MONGODB_URI: 'رابط قاعدة البيانات من MongoDB Atlas',
    JWT_SECRET: 'مفتاح توقيع الجلسات',
    RESEND_API_KEY: 'مفتاح Resend لإرسال البريد',
    BASE_URL: 'عنوان الخدمة العام',
  };

  for (const [key, description] of Object.entries(required)) {
    if (process.env[key]) ok(`${key} موجود`);
    else fail(`${key} مفقود — ${description}`);
  }

  // Shape checks on the values themselves.
  const baseUrl = process.env.BASE_URL;
  if (baseUrl) {
    if (!/^https?:\/\//i.test(baseUrl)) {
      fail(`BASE_URL يجب أن يبدأ بـ https:// — القيمة الحالية: ${baseUrl}`);
    } else if (baseUrl.endsWith('/')) {
      warn('BASE_URL ينتهي بشرطة مائلة — سيُحذف تلقائياً، لكن يُفضَّل إزالتها');
    } else if (/localhost|127\.0\.0\.1/.test(baseUrl) && process.env.NODE_ENV === 'production') {
      fail('BASE_URL يشير إلى localhost في بيئة الإنتاج — روابط التأكيد لن تعمل');
    } else {
      ok(`BASE_URL صحيح: ${baseUrl}`);
    }
  }

  const secret = process.env.JWT_SECRET;
  if (secret) {
    if (secret.length < 32) {
      fail(`JWT_SECRET قصير جداً (${secret.length} حرفاً). استخدم 32 حرفاً على الأقل:\n` +
        '      node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
    } else if (/^(replace|changeme|secret|test)/i.test(secret)) {
      fail('JWT_SECRET يبدو قيمة افتراضية — غيّره إلى قيمة عشوائية');
    } else {
      ok(`JWT_SECRET بطول ${secret.length} حرفاً`);
    }
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey) {
    if (!resendKey.startsWith('re_')) {
      fail('RESEND_API_KEY يجب أن يبدأ بـ re_ — تحقق من المفتاح في resend.com/api-keys');
    } else {
      ok('RESEND_API_KEY بالصيغة الصحيحة');
    }
  }

  const mailFrom = process.env.MAIL_FROM || '';
  if (mailFrom.includes('resend.dev')) {
    warn(
      'MAIL_FROM يستخدم نطاق resend.dev التجريبي: لن تصل الرسائل إلا إلى بريد حسابك في Resend.\n' +
      '      وثّق نطاقك في resend.com/domains ثم غيّر MAIL_FROM.'
    );
  } else if (mailFrom) {
    ok(`MAIL_FROM: ${mailFrom}`);
  } else {
    warn('MAIL_FROM غير محدد — سيُستخدم onboarding@resend.dev التجريبي');
  }

  if (process.env.PORT && process.env.NODE_ENV === 'production') {
    warn('PORT محدد يدوياً — Render يضبطه تلقائياً، يُفضَّل حذفه');
  }
}

function checkModules() {
  section('4. تحميل الوحدات');

  const modules = [
    'src/domain/constants.js',
    'src/domain/validators.js',
    'src/domain/schema.js',
    'src/domain/pricing.js',
    'src/domain/subscription.js',
    'src/domain/progress.js',
    'src/domain/permissions.js',
    'src/domain/tender.js',
  ];

  for (const file of modules) {
    try {
      require(path.join(ROOT, file));
      ok(file);
    } catch (err) {
      fail(`${file} — ${err.message}`);
    }
  }

  // These need the npm packages installed.
  for (const file of ['src/models/index.js', 'src/routes/index.js', 'src/app.js']) {
    try {
      require(path.join(ROOT, file));
      ok(file);
    } catch (err) {
      if (err.code === 'MODULE_NOT_FOUND' && /Cannot find module '(?!\.)/.test(err.message)) {
        fail(`${file} — حزمة ناقصة: ${err.message.split("'")[1]} (نفّذ npm install)`);
      } else {
        fail(`${file} — ${err.message}`);
      }
    }
  }
}

function checkDomainLogic() {
  section('5. اختبار سريع للمنطق التجاري');

  try {
    const pricing = require(path.join(ROOT, 'src/domain/pricing.js'));

    const vat = pricing.applyVat(100);
    if (vat.vat === 15 && vat.gross === 115) ok('حساب ضريبة القيمة المضافة صحيح');
    else fail(`حساب الضريبة خاطئ: ${JSON.stringify(vat)}`);

    const boq = pricing.computeBOQ([
      { quantity: 3, unitPrice: 0.1 },
      { quantity: 3, unitPrice: 0.1 },
    ], { vatRate: 0 });
    if (boq.subtotal === 0.6) ok('جمع المبالغ دقيق (بدون انحراف الفواصل العشرية)');
    else fail(`انحراف في جمع المبالغ: ${boq.subtotal}`);

    const subscription = require(path.join(ROOT, 'src/domain/subscription.js'));
    const limit = subscription.checkLimit({ limit: 5, current: 5 });
    if (limit.allowed === false) ok('فرض حدود الخطة يعمل');
    else fail('فرض حدود الخطة لا يعمل');

    const validators = require(path.join(ROOT, 'src/domain/validators.js'));
    if (validators.normalizeSaudiMobile('0512345678') === '+966512345678') {
      ok('تطبيع أرقام الجوال السعودية يعمل');
    } else {
      fail('تطبيع أرقام الجوال لا يعمل');
    }
  } catch (err) {
    fail(`تعذّر اختبار المنطق: ${err.message}`);
  }
}

async function checkDatabase() {
  section('6. الاتصال بقاعدة البيانات');

  if (!process.env.MONGODB_URI) {
    fail('تم التخطي — MONGODB_URI غير محدد');
    return;
  }

  let mongoose;
  try {
    mongoose = require('mongoose');
  } catch {
    fail('mongoose غير مثبّت — نفّذ npm install');
    return;
  }

  try {
    await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 8000 });
    ok(`الاتصال ناجح بقاعدة "${mongoose.connection.name}"`);

    const { Plan, User } = require(path.join(ROOT, 'src/models'));
    const [planCount, adminCount] = await Promise.all([
      Plan.countDocuments(),
      User.countDocuments({ role: 'admin' }),
    ]);

    if (planCount > 0) ok(`${planCount} خطة اشتراك موجودة`);
    else warn('لا توجد خطط — نفّذ npm run seed');

    if (adminCount > 0) ok(`${adminCount} حساب مشرف موجود`);
    else warn('لا يوجد حساب مشرف — نفّذ npm run seed مع ADMIN_EMAIL و ADMIN_PASSWORD');

    await mongoose.connection.close();
  } catch (err) {
    fail(`فشل الاتصال: ${err.message}`);
    if (/whitelist|IP/i.test(err.message)) {
      console.log('      في MongoDB Atlas → Network Access، اسمح بـ 0.0.0.0/0');
    }
    if (/authentication failed/i.test(err.message)) {
      console.log('      تحقق من اسم المستخدم وكلمة المرور في رابط الاتصال');
    }
  }
}

// ---------------------------------------------------------------------------

async function run() {
  console.log('\n\u001b[1m🔍 فحص ما قبل النشر — منصة البناء الذكي\u001b[0m');

  checkFiles();
  checkPackageJson();
  checkEnv();
  checkModules();
  checkDomainLogic();
  await checkDatabase();

  console.log('\n' + '─'.repeat(56));
  if (failures === 0 && warnings === 0) {
    console.log('\u001b[32m\u001b[1m✅ كل الفحوص ناجحة — جاهز للنشر.\u001b[0m\n');
    process.exit(0);
  } else if (failures === 0) {
    console.log(`\u001b[33m\u001b[1m⚠️  ${warnings} تنبيه، بدون أخطاء — يمكن النشر مع مراجعة التنبيهات.\u001b[0m\n`);
    process.exit(0);
  } else {
    console.log(`\u001b[31m\u001b[1m❌ ${failures} خطأ و ${warnings} تنبيه — أصلح الأخطاء قبل النشر.\u001b[0m\n`);
    process.exit(1);
  }
}

run();
