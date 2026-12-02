# بنّاء — نظام الحسابات وتأكيد البريد والاشتراكات

> **هذا بديل للنسخة الإنشائية.** النسخة السابقة
> (`smart-construction`) بُنيت على فهم خاطئ: قرأتُ "Smart Construction
> Platform" فافترضت منصة مقاولات، وبنيت مناقصات وعروض أسعار وجداول كميات
> وأسعار خرسانة. منصتك في الواقع **منصة لبناء التطبيقات بالذكاء
> الاصطناعي**. كل ما يخص المقاولات حُذف من هذه النسخة.

ما يقدّمه هذا النظام لمنصتك، وهو ما كان ناقصاً فعلاً حسب ما ظهر من موقعك:

1. **التسجيل** — موقعك لا يحتوي نموذج إنشاء حساب إطلاقاً، فقط دخول ونسيان كلمة مرور.
2. **تأكيد البريد الإلكتروني** — الطلب الأصلي، عبر Resend.
3. **الباقات والاشتراكات** — رابط "الباقات" في موقعك يشير إلى `#plans` بلا محتوى.

**التقنيات:** Node.js + Express + MongoDB (Mongoose) + Resend.
الواجهة عربية RTL بدون أي إطار عمل أمامي.

---

## 1. ما يجب أن تفعله أولاً (الخطوة الحرجة)

النظام لا يعرف أسماء مجموعاتك في قاعدة البيانات، **ولن يخمّنها**. لذلك
حدود الباقات لن تُفرض حتى تربطها بنماذجك.

افتح `server.js` وابحث عن قسم **"ربط عدّادات الاستهلاك"**، وعدّله ليطابق
منصتك:

```js
const usage = require('./src/domain/usage');
const App = require('./src/models/App');              // نموذجك الحالي
const Generation = require('./src/models/Generation'); // نموذجك الحالي

usage.register({
  apps: (userId) => App.countDocuments({ owner: userId }),

  aiCallsPerMonth: (userId) => Generation.countDocuments({
    user: userId,
    createdAt: { $gte: usage.startOfMonth() },
  }),

  deploymentsPerMonth: (userId) => App.countDocuments({
    owner: userId,
    lastDeployedAt: { $gte: usage.startOfMonth() },
  }),

  teamMembers: async (userId) => 0,
});
```

**لو لم تفعل هذا:** الاستهلاك يُحتسب صفراً، فيستطيع أي مستخدم على الباقة
المجانية بناء تطبيقات بلا حد. النظام لا يفشل بصمت — يخبرك في ثلاثة مواضع:

- سجل التشغيل عند الإقلاع
- `GET /health` في حقل `unenforcedLimits`
- `npm run verify` يُرجع خطأ، ولوحة المشرف تعرض تحذيراً أحمر

---

## 2. التشغيل

```bash
npm install
cp .env.example .env          # املأ MONGODB_URI, JWT_SECRET, RESEND_API_KEY, BASE_URL
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # لـ JWT_SECRET

npm run verify                # فحص شامل قبل النشر
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD="StrongPass123" npm run seed
npm start
```

| الأمر | الوظيفة |
|---|---|
| `npm start` | تشغيل الخادم |
| `npm run dev` | تشغيل مع إعادة التحميل |
| `npm test` | 159 اختبار للمنطق التجاري (بدون قاعدة بيانات) |
| `npm run verify` | فحص الملفات والمتغيرات والوحدات وربط العدّادات والاتصال |
| `npm run seed` | تهيئة الباقات وحساب المشرف |

---

## 3. الدمج مع منصتك الحالية

### الخيار (أ) — خدمة واحدة

ادمج الملفات في مشروعك الحالي، واستورد المسارات:

```js
const { api, pagesRouter } = require('./src/routes');
app.use('/api', api);
app.use('/', pagesRouter);   // مهم: /verify-email يجب أن يبقى على الجذر
```

ثم استخدم الحمايات على مساراتك:

```js
const { requireAuth, requireVerified } = require('./src/middleware/auth');
const {
  requireActiveSubscription, enforcePlanLimit,
  enforcePromptLimit, requireFeature,
} = require('./src/middleware/subscriptionGate');

// إنشاء تطبيق: يتطلب اشتراكاً ويفرض حد عدد التطبيقات
app.post('/api/apps',
  requireAuth, requireVerified,
  requireActiveSubscription, enforcePlanLimit('apps'),
  createAppHandler);

// التوليد: يفرض حد الطلبات الشهرية وسقف طول الوصف
app.post('/api/generate',
  requireAuth, requireVerified,
  requireActiveSubscription,
  enforcePlanLimit('aiCallsPerMonth'),
  enforcePromptLimit('prompt'),     // يقرأ req.body.prompt
  generateHandler);

// النشر على نطاق خاص: ميزة مفتوحة بالباقة فقط
app.post('/api/apps/:id/domain',
  requireAuth, requireActiveSubscription,
  requireFeature('customDomain'),
  attachDomainHandler);
```

إذا كانت واجهتك الحالية تخدم الصفحات، عطّل الملفات الساكنة هنا:

```js
const app = createApp({ serveStatic: false });
```

### الخيار (ب) — خدمة منفصلة

انشره كخدمة Render ثانية على نفس `MONGODB_URI`، واضبط `CORS_ORIGIN` على
نطاق منصتك. مناسب إذا لم ترغب في لمس الكود الحالي.

---

## 4. أبعاد الباقة

معرَّفة في مكان واحد: `src/domain/constants.js`.

| البُعد | النوع | يُفرض كيف |
|---|---|---|
| `apps` | عدّاد تراكمي | `enforcePlanLimit('apps')` |
| `aiCallsPerMonth` | عدّاد شهري | `enforcePlanLimit('aiCallsPerMonth')` |
| `deploymentsPerMonth` | عدّاد شهري | `enforcePlanLimit('deploymentsPerMonth')` |
| `teamMembers` | عدّاد تراكمي | `enforcePlanLimit('teamMembers')` |
| `storageMB` | كمية مقيسة | يُعرض كشريط استهلاك |
| `promptChars` | سقف تحقق | `enforcePromptLimit('prompt')` |

المزايا المنطقية (`customDomain`, `privateApps`, `removeBranding`,
`priorityQueue`) تُفرض بـ `requireFeature()`.

> `promptChars` ليست عدّاداً: عرضها كـ "0 / 5000" شريطَ استهلاك لا معنى له،
> فهي مستثناة من `METERED_LIMITS` ومُختبرة على ذلك.

الباقات الأولية في `src/scripts/seed.js`: مجانية (تطبيق واحد، 25 توليد
شهرياً)، مبتدئة 49 ر.س، احترافية 149 ر.س، أعمال 499 ر.س. **هذه أرقام
افتراضية وليست أسعارك** — عدّلها من الملف أو من `/admin.html`.

---

## 5. تدفق تأكيد البريد

```
POST /api/auth/register
  → مستخدم بـ isVerified: false + منح الباقة المجانية تلقائياً
  → رمز عشوائي 32 بايت، يُخزَّن منه SHA-256 فقط
  → إرسال: ${BASE_URL}/verify-email?token=RAW_TOKEN

GET /verify-email?token=...
  → بحث بالـ hash → تحقق من الصلاحية → isVerified: true + مسح الرمز
  → صفحة تأكيد عربية

POST /api/auth/login
  → 403 EMAIL_NOT_VERIFIED إذا لم يُؤكَّد البريد
```

الواجهة تتعرف على `code === 'EMAIL_NOT_VERIFIED'` وتعرض زر إعادة الإرسال
(بفاصل 60 ثانية).

---

## 6. قرارات أمنية

| القرار | السبب |
|---|---|
| رمز التأكيد يُخزَّن كـ SHA-256 | تسريب القاعدة لا يسمح بتنشيط الحسابات |
| الرمز يُستخدم مرة واحدة وينتهي بعد 24 ساعة | تقليل نافذة الاستغلال |
| `role` غير مقبول في التسجيل إطلاقاً | لا يمكن لأحد تسجيل نفسه كمشرف |
| رسالة واحدة لـ "بريد غير موجود" و"كلمة مرور خاطئة" | لا يكشف البريد المسجَّل |
| `validateBody` يحذف أي حقل غير معرَّف في القواعد | يمنع mass-assignment |
| `stripMongoOperators` يحذف مفاتيح `$` | يمنع NoSQL injection |
| `requireAuth` يقرأ المستخدم من القاعدة كل طلب | الإيقاف وتغيير كلمة المرور يسري فوراً |
| سجل تدقيق يحجب كلمات المرور والرموز | تتبّع بدون تسريب |
| نسخة الباقة محفوظة في الاشتراك | تعديل باقة لا يغيّر ما دفعه مشترك حالي |

### الحساب المالي

كل العمليات بالهللات (أعداد صحيحة). الفرق مُختبر:

```
الجمع العشري المباشر:  0.1×3 + 0.1×3 = 0.6000000000000001
هذا النظام:                           = 0.6
```

---

## 7. الاختبارات

```bash
npm test   # 159 اختبار، 0 فشل
```

- **validators** (24): البريد، الجوال السعودي بكل صيغه (ومنها الأرقام العربية)، السجل التجاري، الآيبان mod-97، قوة كلمة المرور، حجب حقن HTML و Mongo
- **schema** (39): كل الأنواع، الحماية من mass-assignment، تجميع الأخطاء
- **subscription** (31): التواريخ، الحدود (-1 = غير محدود)، كل حالات الوصول، مهلة السماح، انتقالات الحالة
- **pricing** (26): الضريبة ذهاباً وإياباً، دقة الجمع، الفواتير، الترقية في منتصف الدورة
- **permissions** (22): الأدوار، الملكية بكل أسماء الحقول، الفلاتر
- **usage** (17): تسجيل العدّادات، التدهور الآمن عند الفشل، حدود الشهر

---

## 8. ما لم يُنفَّذ

- **بوابة دفع**: التفعيل يدوي. لإضافة Moyasar/Tap/Stripe لاحقاً، المكان
  الوحيد هو `POST /api/subscriptions/request` + webhook يستدعي
  `buildActivation` الموجود والمُختبر.
- **ربط العدّادات**: عليك أنت (القسم 1) — لا أعرف نماذجك.
- **عدّاد التخزين**: `storageMB` يُعرض لكن لا يُحتسب؛ يحتاج قياس حجم ملفات
  التطبيقات من مخزنك.
- **إشعارات فورية**: الإشعارات تُقرأ بالاستعلام لا بالدفع.
- **اختبارات تكامل للمسارات**: المنطق مُختبر بالكامل، المسارات تحتاج
  `mongodb-memory-server`.

---

## 9. مستخدموك الحاليون

حساباتك الموجودة لا تحتوي حقل `isVerified`، وبوابة الدخول ستحجبها. نفّذ
مرة واحدة في `mongosh` **قبل** تشغيل النظام على قاعدتك الحقيقية:

```js
db.users.updateMany(
  { isVerified: { $exists: false } },
  { $set: { isVerified: true, verifiedAt: new Date() } }
);
```

`npm run verify` يفحص هذا ويُرجع خطأ إن وجد مستخدمين بلا الحقل.

---

## 10. ما لم أتحقق منه

لم أشغّل هذا مقابل قاعدة بيانات أو مفتاح Resend حقيقيين — تحميل الحزم
معطّل في البيئة التي بنيتُ فيها. ما فعلته: فحص صياغة كل ملف، 159 اختباراً
للمنطق التجاري، وفحص آلي لتماسك المراجع بين الملفات. هذا ليس بديلاً عن
تشغيل حقيقي. ابدأ بـ `npm run verify` فهو يفحص ما لا تفحصه الاختبارات.
