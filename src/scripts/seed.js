// src/scripts/seed.js
// Seeds subscription plans, the first admin account, and a starter
// material/supplier catalogue.
//
// Run:  npm run seed
// Safe to re-run: it upserts by a stable key and never overwrites an
// existing admin password.

const config = require('../config/env');
const { connectDB, disconnectDB } = require('../config/db');
const { Plan, User, Material, Supplier } = require('../models');
const { ROLES, MATERIAL_CATEGORIES, UNITS, UNLIMITED } = require('../domain/constants');

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

const PLANS = [
  {
    code: 'free',
    nameAr: 'الخطة المجانية',
    descriptionAr: 'للتجربة والمشاريع الصغيرة الفردية.',
    priceSAR: 0,
    billingCycle: 'monthly',
    durationDays: 365,
    isDefault: true,
    sortOrder: 1,
    limits: {
      projects: 1,
      tenders: 2,
      bidsPerMonth: 3,
      teamMembers: 1,
      purchaseOrders: 3,
      storageMB: 50,
    },
    featuresAr: [
      'مشروع واحد',
      'مناقصتان',
      '3 عروض أسعار شهرياً',
      'متابعة المراحل والمهام',
      'حاسبات التكاليف',
    ],
  },
  {
    code: 'basic',
    nameAr: 'الخطة الأساسية',
    descriptionAr: 'للمقاولين والمكاتب الهندسية الصغيرة.',
    priceSAR: 299,
    billingCycle: 'monthly',
    durationDays: 30,
    sortOrder: 2,
    limits: {
      projects: 5,
      tenders: 15,
      bidsPerMonth: 20,
      teamMembers: 5,
      purchaseOrders: 50,
      storageMB: 1024,
    },
    featuresAr: [
      '5 مشاريع',
      '15 مناقصة',
      '20 عرض سعر شهرياً',
      '5 أعضاء في الفريق',
      'تقارير ميدانية بالصور',
      'أوامر شراء ومتابعة الاستلام',
    ],
  },
  {
    code: 'pro',
    nameAr: 'الخطة الاحترافية',
    descriptionAr: 'للشركات المتوسطة التي تدير عدة مشاريع بالتوازي.',
    priceSAR: 799,
    billingCycle: 'monthly',
    durationDays: 30,
    sortOrder: 3,
    badgeAr: 'الأكثر شيوعاً',
    limits: {
      projects: 25,
      tenders: UNLIMITED,
      bidsPerMonth: UNLIMITED,
      teamMembers: 20,
      purchaseOrders: UNLIMITED,
      storageMB: 10240,
    },
    featuresAr: [
      '25 مشروعاً',
      'مناقصات وعروض غير محدودة',
      '20 عضواً في الفريق',
      'تقييم ومقارنة العروض آلياً',
      'كشف العروض غير المنطقية',
      'سجل تدقيق كامل',
    ],
  },
  {
    code: 'enterprise',
    nameAr: 'خطة المؤسسات',
    descriptionAr: 'للشركات الكبيرة والمقاولين من الدرجة الأولى.',
    priceSAR: 2499,
    billingCycle: 'monthly',
    durationDays: 30,
    sortOrder: 4,
    limits: {
      projects: UNLIMITED,
      tenders: UNLIMITED,
      bidsPerMonth: UNLIMITED,
      teamMembers: UNLIMITED,
      purchaseOrders: UNLIMITED,
      storageMB: UNLIMITED,
    },
    featuresAr: [
      'كل شيء غير محدود',
      'دعم فني مخصص',
      'أولوية في المراجعة والتفعيل',
    ],
  },
];

// ---------------------------------------------------------------------------
// Starter material catalogue (global entries, owner: null)
// Prices are placeholders — update them from the dashboard.
// ---------------------------------------------------------------------------

const MATERIALS = [
  { nameAr: 'خرسانة جاهزة مقاومة 300', nameEn: 'Ready-mix concrete C30', category: MATERIAL_CATEGORIES.CONCRETE, unit: UNITS.M3, currentPriceSAR: 260, specificationAr: 'مقاومة 30 نيوتن/مم² بعد 28 يوماً' },
  { nameAr: 'خرسانة جاهزة مقاومة 400', nameEn: 'Ready-mix concrete C40', category: MATERIAL_CATEGORIES.CONCRETE, unit: UNITS.M3, currentPriceSAR: 310 },
  { nameAr: 'حديد تسليح قطر 12 مم', nameEn: 'Rebar 12mm', category: MATERIAL_CATEGORIES.STEEL, unit: UNITS.TON, currentPriceSAR: 3150 },
  { nameAr: 'حديد تسليح قطر 16 مم', nameEn: 'Rebar 16mm', category: MATERIAL_CATEGORIES.STEEL, unit: UNITS.TON, currentPriceSAR: 3100 },
  { nameAr: 'أسمنت بورتلاندي عادي', nameEn: 'Ordinary Portland cement', category: MATERIAL_CATEGORIES.CEMENT, unit: UNITS.BAG, currentPriceSAR: 15, specificationAr: 'كيس 50 كجم' },
  { nameAr: 'بلوك أسمنتي 20 سم', nameEn: 'Concrete block 20cm', category: MATERIAL_CATEGORIES.BLOCKS, unit: UNITS.PCS, currentPriceSAR: 3.5 },
  { nameAr: 'بلوك أسمنتي 15 سم', nameEn: 'Concrete block 15cm', category: MATERIAL_CATEGORIES.BLOCKS, unit: UNITS.PCS, currentPriceSAR: 2.9 },
  { nameAr: 'رمل أحمر', nameEn: 'Red sand', category: MATERIAL_CATEGORIES.AGGREGATE, unit: UNITS.TRUCK, currentPriceSAR: 450 },
  { nameAr: 'بحص (ركام خشن)', nameEn: 'Coarse aggregate', category: MATERIAL_CATEGORIES.AGGREGATE, unit: UNITS.M3, currentPriceSAR: 75 },
  { nameAr: 'عزل مائي بيتوميني', nameEn: 'Bituminous waterproofing', category: MATERIAL_CATEGORIES.INSULATION, unit: UNITS.M2, currentPriceSAR: 28 },
  { nameAr: 'عزل حراري بوليسترين', nameEn: 'Polystyrene thermal insulation', category: MATERIAL_CATEGORIES.INSULATION, unit: UNITS.M2, currentPriceSAR: 22 },
  { nameAr: 'بلاط بورسلان 60×60', nameEn: 'Porcelain tile 60x60', category: MATERIAL_CATEGORIES.FINISHES, unit: UNITS.M2, currentPriceSAR: 65 },
  { nameAr: 'دهان بلاستيك داخلي', nameEn: 'Interior plastic paint', category: MATERIAL_CATEGORIES.FINISHES, unit: UNITS.M2, currentPriceSAR: 18 },
  { nameAr: 'كيبل كهرباء 3×2.5 مم', nameEn: 'Electrical cable 3x2.5mm', category: MATERIAL_CATEGORIES.ELECTRICAL, unit: UNITS.M, currentPriceSAR: 9 },
  { nameAr: 'مواسير PPR قطر 25 مم', nameEn: 'PPR pipe 25mm', category: MATERIAL_CATEGORIES.PLUMBING, unit: UNITS.M, currentPriceSAR: 12 },
  { nameAr: 'مكيف سبليت 24000 وحدة', nameEn: 'Split AC 24000 BTU', category: MATERIAL_CATEGORIES.HVAC, unit: UNITS.PCS, currentPriceSAR: 2400 },
  { nameAr: 'باب خشبي داخلي', nameEn: 'Interior wooden door', category: MATERIAL_CATEGORIES.DOORS_WINDOWS, unit: UNITS.PCS, currentPriceSAR: 850 },
  { nameAr: 'نافذة ألمنيوم مزدوجة', nameEn: 'Double-glazed aluminium window', category: MATERIAL_CATEGORIES.DOORS_WINDOWS, unit: UNITS.M2, currentPriceSAR: 420 },
];

const SUPPLIERS = [
  { nameAr: 'مصنع الخرسانة الوطني', city: 'الرياض', categories: [MATERIAL_CATEGORIES.CONCRETE, MATERIAL_CATEGORIES.CEMENT], deliveryDays: 1, isVerified: true },
  { nameAr: 'مؤسسة الحديد الحديث', city: 'جدة', categories: [MATERIAL_CATEGORIES.STEEL], deliveryDays: 3, isVerified: true },
  { nameAr: 'شركة مواد البناء المتحدة', city: 'الدمام', categories: [MATERIAL_CATEGORIES.BLOCKS, MATERIAL_CATEGORIES.AGGREGATE], deliveryDays: 2 },
  { nameAr: 'معرض التشطيبات الراقية', city: 'الرياض', categories: [MATERIAL_CATEGORIES.FINISHES, MATERIAL_CATEGORIES.DOORS_WINDOWS], deliveryDays: 7 },
];

// ---------------------------------------------------------------------------

async function seedPlans() {
  let created = 0;
  let updated = 0;

  for (const plan of PLANS) {
    const existing = await Plan.findOne({ code: plan.code });
    if (existing) {
      // Refresh presentation fields but leave limits alone, so a live
      // deployment's tuned limits are not silently reset.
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

  // Exactly one default plan.
  await Plan.updateMany({ code: { $ne: 'free' } }, { $set: { isDefault: false } });
  await Plan.updateOne({ code: 'free' }, { $set: { isDefault: true } });

  console.log(`   الخطط: ${created} جديدة، ${updated} محدّثة`);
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
    // Never overwrite an existing password from a seed run.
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

async function seedCatalogue() {
  let materials = 0;
  for (const material of MATERIALS) {
    const existing = await Material.findOne({
      nameAr: material.nameAr,
      unit: material.unit,
      owner: null,
    });
    if (existing) continue;

    await Material.create({
      ...material,
      owner: null,
      priceUpdatedAt: new Date(),
      priceHistory: [{ priceSAR: material.currentPriceSAR, sourceAr: 'سعر مرجعي أولي' }],
    });
    materials += 1;
  }

  let suppliers = 0;
  for (const supplier of SUPPLIERS) {
    const existing = await Supplier.findOne({ nameAr: supplier.nameAr, owner: null });
    if (existing) continue;
    await Supplier.create({ ...supplier, owner: null });
    suppliers += 1;
  }

  console.log(`   الكتالوج: ${materials} مادة، ${suppliers} مورّد`);
}

async function run() {
  console.log(`\n🌱 تهيئة البيانات الأولية — ${config.app.nameAr}\n`);

  try {
    await connectDB();

    await seedPlans();
    await seedAdmin();
    await seedCatalogue();

    console.log('\n✅ تمت التهيئة بنجاح.\n');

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
