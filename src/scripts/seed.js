// src/scripts/seed.js
// تهيئة الباقات وحساب المشرف الأول.
//
//   npm run seed
//
// آمن لإعادة التشغيل: يُحدِّث بمفتاح ثابت ولا يستبدل كلمة مرور مشرف قائم.
//
// ⚠️ الأرقام أدناه افتراضات مبدئية معقولة لمنصة بناء تطبيقات، وليست
//    أسعارك. عدّلها هنا أو من لوحة المشرف بعد التشغيل.

const config = require('../config/env');
const { connectDB, disconnectDB } = require('../config/db');
const { Plan, User } = require('../models');
const { ROLES, UNLIMITED } = require('../domain/constants');

const PLANS = [
  {
    code: 'free',
    nameAr: 'المجانية',
    descriptionAr: 'لتجربة المنصة وبناء تطبيق واحد.',
    priceSAR: 0,
    billingCycle: 'monthly',
    durationDays: 365,
    isDefault: true,
    sortOrder: 1,
    limits: {
      apps: 1,
      aiCallsPerMonth: 25,
      deploymentsPerMonth: 3,
      promptChars: 2000,
      storageMB: 50,
      teamMembers: 1,
    },
    features: {
      customDomain: false,
      privateApps: false,
      removeBranding: false,
      priorityQueue: false,
    },
    featuresAr: [
      'تطبيق واحد',
      '25 طلب توليد شهرياً',
      '3 عمليات نشر شهرياً',
      'وصف حتى 2000 حرف',
    ],
  },
  {
    code: 'starter',
    nameAr: 'المبتدئة',
    descriptionAr: 'لمن يبني عدة تطبيقات صغيرة.',
    priceSAR: 49,
    billingCycle: 'monthly',
    durationDays: 30,
    sortOrder: 2,
    limits: {
      apps: 3,
      aiCallsPerMonth: 200,
      deploymentsPerMonth: 20,
      promptChars: 5000,
      storageMB: 500,
      teamMembers: 1,
    },
    features: {
      customDomain: false,
      privateApps: true,
      removeBranding: false,
      priorityQueue: false,
    },
    featuresAr: [
      '3 تطبيقات',
      '200 طلب توليد شهرياً',
      '20 عملية نشر شهرياً',
      'وصف حتى 5000 حرف',
      'تطبيقات خاصة',
    ],
  },
  {
    code: 'pro',
    nameAr: 'الاحترافية',
    descriptionAr: 'لمن يبني ويطلق تطبيقات بشكل مستمر.',
    priceSAR: 149,
    billingCycle: 'monthly',
    durationDays: 30,
    sortOrder: 3,
    badgeAr: 'الأكثر شيوعاً',
    limits: {
      apps: 10,
      aiCallsPerMonth: 1500,
      deploymentsPerMonth: UNLIMITED,
      promptChars: 10000,
      storageMB: 5120,
      teamMembers: 5,
    },
    features: {
      customDomain: true,
      privateApps: true,
      removeBranding: true,
      priorityQueue: false,
    },
    featuresAr: [
      '10 تطبيقات',
      '1500 طلب توليد شهرياً',
      'نشر غير محدود',
      'نطاق خاص لتطبيقاتك',
      'إزالة علامة المنصة',
      '5 أعضاء في الفريق',
    ],
  },
  {
    code: 'business',
    nameAr: 'الأعمال',
    descriptionAr: 'للفرق والشركات بلا حدود.',
    priceSAR: 499,
    billingCycle: 'monthly',
    durationDays: 30,
    sortOrder: 4,
    limits: {
      apps: UNLIMITED,
      aiCallsPerMonth: UNLIMITED,
      deploymentsPerMonth: UNLIMITED,
      promptChars: UNLIMITED,
      storageMB: UNLIMITED,
      teamMembers: UNLIMITED,
    },
    features: {
      customDomain: true,
      privateApps: true,
      removeBranding: true,
      priorityQueue: true,
    },
    featuresAr: [
      'كل شيء غير محدود',
      'أولوية في طابور التوليد',
      'دعم فني مخصص',
    ],
  },
];

async function seedPlans() {
  let created = 0;
  let updated = 0;

  for (const plan of PLANS) {
    const existing = await Plan.findOne({ code: plan.code });
    if (existing) {
      // تُحدَّث حقول العرض فقط، وتُترك الحدود كما ضبطتها في الإنتاج.
      existing.nameAr = plan.nameAr;
      existing.descriptionAr = plan.descriptionAr;
      existing.featuresAr = plan.featuresAr;
      existing.badgeAr = plan.badgeAr || null;
      existing.sortOrder = plan.sortOrder;
      await existing.save();
      updated += 1;
    } else {
      await Plan.create(plan);
      created += 1;
    }
  }

  await Plan.updateMany({ code: { $ne: 'free' } }, { $set: { isDefault: false } });
  await Plan.updateOne({ code: 'free' }, { $set: { isDefault: true } });

  console.log(`   الباقات: ${created} جديدة، ${updated} محدّثة`);
}

async function seedAdmin() {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  const name = process.env.ADMIN_NAME || 'مشرف المنصة';

  if (!email || !password) {
    console.log(
      '   المشرف: تم التخطي — ضع ADMIN_EMAIL و ADMIN_PASSWORD في البيئة لإنشاء حساب مشرف.'
    );
    return;
  }

  const existing = await User.findOne({ email });

  if (existing) {
    if (existing.role !== ROLES.ADMIN) {
      existing.role = ROLES.ADMIN;
      await existing.save({ validateModifiedOnly: true });
      console.log(`   المشرف: تم ترقية ${email} إلى مشرف`);
    } else {
      console.log(`   المشرف: ${email} موجود بالفعل (لم تُغيَّر كلمة المرور)`);
    }
    return;
  }

  const admin = new User({
    name,
    email,
    password,
    role: ROLES.ADMIN,
    isVerified: true,
    verifiedAt: new Date(),
  });
  await admin.save();
  console.log(`   المشرف: تم إنشاء ${email}`);
}

async function run() {
  console.log(`\n🌱 تهيئة البيانات الأولية — ${config.app.nameAr}\n`);

  try {
    await connectDB();
    await seedPlans();
    await seedAdmin();

    console.log('\n✅ تمت التهيئة بنجاح.\n');
    console.log('⚠️  الأسعار والحدود افتراضات مبدئية — عدّلها من /admin.html أو من هذا الملف.\n');

    if (!process.env.ADMIN_EMAIL) {
      console.log('لإنشاء حساب مشرف:');
      console.log('  ADMIN_EMAIL=you@example.com ADMIN_PASSWORD="StrongPass123" npm run seed\n');
    }

    await disconnectDB();
    process.exit(0);
  } catch (err) {
    console.error('\n❌ فشلت التهيئة:', err.message);
    if (!config.isProd) console.error(err.stack);
    await disconnectDB().catch(() => {});
    process.exit(1);
  }
}

run();
