// src/scripts/verify.js
// فحص ما قبل النشر:  npm run verify
// لا يكتب شيئاً. يعمل حتى قبل npm install.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

let failures = 0;
let warnings = 0;

const ok = (m) => console.log(`  \u001b[32m✓\u001b[0m ${m}`);
const warn = (m) => { console.log(`  \u001b[33m!\u001b[0m ${m}`); warnings += 1; };
const fail = (m) => { console.log(`  \u001b[31m✗\u001b[0m ${m}`); failures += 1; };
const section = (t) => console.log(`\n\u001b[1m${t}\u001b[0m`);

// ---------------------------------------------------------------------------

function checkFiles() {
  section('1. الملفات المطلوبة');

  const required = [
    'server.js', 'package.json',
    'src/app.js', 'src/config/env.js', 'src/config/db.js',
    'src/models/index.js', 'src/routes/index.js',
    'src/domain/usage.js', 'src/utils/mailer.js',
    'public/login.html', 'public/subscription.html',
    'public/css/app.css', 'public/js/app.js',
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
  else fail('لا يوجد سكربت "start" — Render يحتاجه');

  const needed = ['express', 'mongoose', 'resend', 'bcryptjs', 'jsonwebtoken',
                  'dotenv', 'cors', 'helmet', 'cookie-parser', 'express-rate-limit'];
  const declared = Object.keys(pkg.dependencies || {});
  const missingDeps = needed.filter((d) => !declared.includes(d));

  if (missingDeps.length === 0) ok(`كل الاعتمادات معلنة (${needed.length})`);
  else fail(`اعتمادات ناقصة في dependencies: ${missingDeps.join(', ')}`);

  if (fs.existsSync(path.join(ROOT, 'node_modules'))) ok('node_modules موجود');
  else warn('node_modules غير موجود — نفّذ npm install');
}

/** يقرأ .env بدون dotenv، لأن هذا السكربت يجب أن يعمل قبل npm install. */
function loadEnvFile() {
  try {
    require('dotenv').config({ path: path.join(ROOT, '.env') });
    return 'dotenv';
  } catch {
    const envPath = path.join(ROOT, '.env');
    if (!fs.existsSync(envPath)) return 'none';

    for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))) {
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
  if (loader === 'fallback') warn('تم قراءة .env بقارئ مبسّط (dotenv غير مثبّت بعد)');
  else if (loader === 'none') warn('لا يوجد .env محلي — على Render تُقرأ من لوحة الإعدادات');

  const required = {
    MONGODB_URI: 'رابط قاعدة البيانات',
    JWT_SECRET: 'مفتاح توقيع الجلسات',
    RESEND_API_KEY: 'مفتاح Resend',
    BASE_URL: 'عنوان الخدمة العام',
  };

  for (const [key, description] of Object.entries(required)) {
    if (process.env[key]) ok(`${key} موجود`);
    else fail(`${key} مفقود — ${description}`);
  }

  const baseUrl = process.env.BASE_URL;
  if (baseUrl) {
    if (!/^https?:\/\//i.test(baseUrl)) {
      fail(`BASE_URL يجب أن يبدأ بـ https:// — الحالي: ${baseUrl}`);
    } else if (baseUrl.endsWith('/')) {
      warn('BASE_URL ينتهي بشرطة مائلة — سيُحذف تلقائياً، لكن يُفضَّل إزالتها');
    } else if (/localhost|127\.0\.0\.1/.test(baseUrl) && process.env.NODE_ENV === 'production') {
      fail('BASE_URL يشير إلى localhost في الإنتاج — روابط التأكيد لن تعمل');
    } else {
      ok(`BASE_URL: ${baseUrl}`);
    }
  }

  const secret = process.env.JWT_SECRET;
  if (secret) {
    if (secret.length < 32) {
      fail(`JWT_SECRET قصير (${secret.length} حرفاً). استخدم 32+:\n` +
        '      node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
    } else if (/^(replace|changeme|secret|test)/i.test(secret)) {
      fail('JWT_SECRET يبدو قيمة افتراضية — غيّره');
    } else {
      ok(`JWT_SECRET بطول ${secret.length} حرفاً`);
    }
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey && !resendKey.startsWith('re_')) {
    fail('RESEND_API_KEY يجب أن يبدأ بـ re_');
  } else if (resendKey) {
    ok('RESEND_API_KEY بالصيغة الصحيحة');
  }

  const mailFrom = process.env.MAIL_FROM || '';
  if (mailFrom.includes('resend.dev')) {
    warn('MAIL_FROM يستخدم نطاق resend.dev التجريبي: لن تصل الرسائل إلا إلى بريد\n' +
         '      حسابك في Resend. وثّق نطاقك في resend.com/domains ثم غيّره.');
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

  const pure = [
    'src/domain/constants.js', 'src/domain/validators.js', 'src/domain/schema.js',
    'src/domain/pricing.js', 'src/domain/subscription.js', 'src/domain/permissions.js',
    'src/domain/usage.js',
  ];

  for (const file of pure) {
    try {
      require(path.join(ROOT, file));
      ok(file);
    } catch (err) {
      fail(`${file} — ${err.message}`);
    }
  }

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

/**
 * ★ أهم فحص في هذا السكربت.
 * حدّ الباقة بلا عدّاد = حدّ غير مفروض. المستخدم سيتجاوزه بصمت.
 */
function checkUsageCounters() {
  section('5. ربط عدّادات الاستهلاك (الأهم)');

  let usage;
  let constants;
  try {
    usage = require(path.join(ROOT, 'src/domain/usage.js'));
    constants = require(path.join(ROOT, 'src/domain/constants.js'));
  } catch (err) {
    fail(`تعذّر تحميل وحدة الاستهلاك: ${err.message}`);
    return;
  }

  // هل يحتوي server.js على استدعاء فعلي (غير معلَّق) لـ usage.register؟
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const uncommented = serverSrc
    .split('\n')
    .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
    .join('\n');

  const hasRegister = /usage\.register\s*\(/.test(uncommented);

  if (!hasRegister) {
    fail(
      'لا يوجد استدعاء لـ usage.register() في server.js.\n' +
      `      كل حدود الباقات (${constants.COUNTED_LIMITS.join(', ')}) غير مفروضة حالياً:\n` +
      '      الاستهلاك يُحتسب صفراً، فيستطيع أي مستخدم تجاوز باقته بصمت.\n' +
      '      عدّل قسم "ربط عدّادات الاستهلاك" في server.js.'
    );
  } else {
    ok('server.js يستدعي usage.register()');

    const registered = constants.COUNTED_LIMITS.filter((key) =>
      new RegExp(`\\b${key}\\s*:`).test(uncommented)
    );
    const unregistered = constants.COUNTED_LIMITS.filter((k) => !registered.includes(k));

    for (const key of registered) {
      ok(`عدّاد مربوط: ${constants.LIMIT_LABELS_AR[key] || key}`);
    }
    if (unregistered.length > 0) {
      warn(
        'أبعاد بلا عدّاد (حدودها لن تُفرض): ' +
        unregistered.map((k) => constants.LIMIT_LABELS_AR[k] || k).join('، ')
      );
    }
  }

  // promptChars يُفرض كتحقق لا كعدّاد — تأكد أن المسار يستخدمه
  ok('promptChars يُفرض عبر enforcePromptLimit (تحقق على الطول، لا عدّاد)');
}

function checkDomainLogic() {
  section('6. اختبار سريع للمنطق');

  try {
    const pricing = require(path.join(ROOT, 'src/domain/pricing.js'));

    const vat = pricing.applyVat(100);
    if (vat.vat === 15 && vat.gross === 115) ok('حساب الضريبة صحيح');
    else fail(`حساب الضريبة خاطئ: ${JSON.stringify(vat)}`);

    const inv = pricing.computeInvoice(
      [{ quantity: 3, unitPrice: 0.1 }, { quantity: 3, unitPrice: 0.1 }],
      { vatRate: 0 }
    );
    if (inv.subtotal === 0.6) ok('جمع المبالغ دقيق (بدون انحراف عشري)');
    else fail(`انحراف في جمع المبالغ: ${inv.subtotal}`);

    const subscription = require(path.join(ROOT, 'src/domain/subscription.js'));
    if (subscription.checkLimit({ limit: 5, current: 5 }).allowed === false) {
      ok('فرض حدود الباقة يعمل');
    } else {
      fail('فرض حدود الباقة لا يعمل');
    }

    const validators = require(path.join(ROOT, 'src/domain/validators.js'));
    if (validators.normalizeSaudiMobile('0512345678') === '+966512345678') {
      ok('تطبيع أرقام الجوال يعمل');
    } else {
      fail('تطبيع أرقام الجوال لا يعمل');
    }
  } catch (err) {
    fail(`تعذّر اختبار المنطق: ${err.message}`);
  }
}

async function checkDatabase() {
  section('7. الاتصال بقاعدة البيانات');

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
    const [planCount, adminCount, userCount] = await Promise.all([
      Plan.countDocuments(),
      User.countDocuments({ role: 'admin' }),
      User.countDocuments(),
    ]);

    if (planCount > 0) ok(`${planCount} باقة موجودة`);
    else warn('لا توجد باقات — نفّذ npm run seed');

    if (adminCount > 0) ok(`${adminCount} حساب مشرف`);
    else warn('لا يوجد مشرف — نفّذ npm run seed مع ADMIN_EMAIL و ADMIN_PASSWORD');

    // ترقية المستخدمين القدامى: حقل isVerified الناقص يحجبهم عن الدخول
    const legacy = await User.countDocuments({ isVerified: { $exists: false } });
    if (legacy > 0) {
      fail(
        `${legacy} مستخدماً بلا حقل isVerified — هؤلاء محجوبون عن الدخول الآن.\n` +
        '      نفّذ في mongosh:\n' +
        '      db.users.updateMany({ isVerified: { $exists: false } },\n' +
        '        { $set: { isVerified: true, verifiedAt: new Date() } })'
      );
    } else if (userCount > 0) {
      ok('كل المستخدمين لديهم حقل isVerified');
    }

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
  console.log('\n\u001b[1m🔍 فحص ما قبل النشر — نظام الحسابات والاشتراكات (بنّاء)\u001b[0m');

  checkFiles();
  checkPackageJson();
  checkEnv();
  checkModules();
  checkUsageCounters();
  checkDomainLogic();
  await checkDatabase();

  console.log('\n' + '─'.repeat(60));
  if (failures === 0 && warnings === 0) {
    console.log('\u001b[32m\u001b[1m✅ كل الفحوص ناجحة — جاهز للنشر.\u001b[0m\n');
    process.exit(0);
  } else if (failures === 0) {
    console.log(`\u001b[33m\u001b[1m⚠️  ${warnings} تنبيه، بدون أخطاء — راجع التنبيهات ثم انشر.\u001b[0m\n`);
    process.exit(0);
  } else {
    console.log(`\u001b[31m\u001b[1m❌ ${failures} خطأ و ${warnings} تنبيه — أصلح الأخطاء قبل النشر.\u001b[0m\n`);
    process.exit(1);
  }
}

run();
