# النشر على Render

## 1. قاعدة البيانات — MongoDB Atlas

1. أنشئ حساباً على [mongodb.com/atlas](https://www.mongodb.com/atlas) واختر
   الخطة المجانية (M0).
2. **Database Access** → أنشئ مستخدماً بكلمة مرور قوية (تجنّب الرموز
   `@ : / ?` لأنها تحتاج ترميزاً في الرابط).
3. **Network Access** → `Add IP Address` → **Allow Access from Anywhere
   (0.0.0.0/0)**.
   عناوين Render الصادرة متغيّرة، لذا تقييد العناوين سيقطع الاتصال عشوائياً.
4. **Connect → Drivers** → انسخ الرابط، وضع اسم قاعدة البيانات قبل `?`:

```
mongodb+srv://user:pass@cluster0.xxxxx.mongodb.net/smart_construction?retryWrites=true&w=majority
```

---

## 2. البريد الإلكتروني — Resend

Resend يُستخدم لأن **Render يحجب منافذ SMTP الصادرة (25/465/587)**، وResend
يعمل عبر HTTPS على المنفذ 443.

1. سجّل على [resend.com](https://resend.com).
2. **API Keys** → أنشئ مفتاحاً (يبدأ بـ `re_`).

### ⚠️ أهم خطوة: توثيق النطاق

العنوان التجريبي `onboarding@resend.dev` **يوصّل الرسائل فقط إلى البريد
المسجَّل في حسابك على Resend**. أي مستلم آخر يُرجع:

```
403: You can only send testing emails to your own email address
```

هذا السبب الأول لشكوى "رسائل التأكيد لا تصل". لإرسال رسائل لمستخدمين حقيقيين:

1. **Domains** → `Add Domain` → أدخل نطاقك
   (يُفضَّل نطاق فرعي مثل `mail.yourdomain.com`).
2. أضف سجلات DNS التي يعطيها لك Resend (SPF/TXT و DKIM و MX) عند مزوّد
   نطاقك.
3. انتظر حتى تصبح الحالة **Verified**.
4. اضبط `MAIL_FROM` على عنوان **على نفس النطاق الموثّق بالضبط**:

```
MAIL_FROM=منصة البناء الذكي <no-reply@mail.yourdomain.com>
```

> نطاق مختلف عن الموثّق يُرجع 403 أيضاً، حتى لو كان النطاق موثّقاً.

**حدود الخطة المجانية:** 100 رسالة يومياً، 3000 شهرياً.

---

## 3. إنشاء الخدمة على Render

1. [dashboard.render.com](https://dashboard.render.com) → **New → Web Service**.
2. اربط مستودع Git.
3. الإعدادات:

| الإعداد | القيمة |
|---|---|
| Environment | `Node` |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Health Check Path | `/health` |

> لا تضع `PORT` في المتغيرات — Render يضبطه، والكود يقرأه من
> `process.env.PORT`.

---

## 4. متغيرات البيئة

Service → **Environment** → أضف:

| المتغير | مطلوب | مثال |
|---|---|---|
| `NODE_ENV` | ✓ | `production` |
| `MONGODB_URI` | ✓ | رابط Atlas من الخطوة 1 |
| `JWT_SECRET` | ✓ | 64 حرفاً عشوائياً (انظر أدناه) |
| `RESEND_API_KEY` | ✓ | `re_...` |
| `BASE_URL` | ✓ | `https://your-service.onrender.com` |
| `MAIL_FROM` | ✓ | `منصة البناء الذكي <no-reply@yourdomain.com>` |
| `APP_NAME` | | `منصة البناء الذكي` |
| `SUPPORT_EMAIL` | | `support@yourdomain.com` |
| `CORS_ORIGIN` | | نطاق الواجهة إن كانت منفصلة |
| `SUBSCRIPTION_GRACE_DAYS` | | `3` |
| `VAT_RATE` | | `0.15` |

توليد `JWT_SECRET`:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

> `BASE_URL` بدون شرطة مائلة في النهاية. هذا ما تُبنى منه روابط التأكيد —
> إذا كان خاطئاً ستصل روابط لا تعمل.

---

## 5. التهيئة الأولى

بعد نجاح أول نشر، افتح **Shell** في لوحة Render:

```bash
# فحص كل شيء أولاً
npm run verify

# ثم إنشاء الخطط وحساب المشرف
ADMIN_EMAIL=you@example.com ADMIN_PASSWORD="StrongPass123" npm run seed
```

ثم سجّل الدخول على `https://your-service.onrender.com/login.html` وافتح
`/admin.html`.

> احذف `ADMIN_PASSWORD` من متغيرات البيئة بعد ذلك إن أضفتها هناك.

---

## 6. التحقق من النشر

بالترتيب — كل خطوة تستبعد سبباً:

**1. السجلات (Logs)** — ابحث عن:
```
✅ [db] connected to "smart_construction"
🚀 الخادم يعمل على المنفذ 10000
```

**2. فحص الصحة:** افتح `/health` → يجب أن يُرجع `"db": "connected"`.

**3. سجّل حساباً تجريبياً** باستخدام **بريد حسابك في Resend** إن لم يكن
نطاقك موثّقاً بعد.

**4. سجل Resend:** [resend.com/emails](https://resend.com/emails) — إن لم
تظهر الرسالة فالمشكلة في المفتاح، وإن ظهرت فاشلة فالرسالة توضح السبب.

**5. اختبر البوابة:** جرّب تسجيل الدخول **قبل** التأكيد — يجب أن يُرجع
`403` مع `EMAIL_NOT_VERIFIED`. هذه أهم خطوة لأنها تثبت أن الحماية تعمل.

**6. اضغط الرابط** ثم سجّل الدخول — يجب أن تحصل على `token`.

اختبار سريع من الطرفية:

```bash
BASE=https://your-service.onrender.com

curl -s "$BASE/health"

curl -s -X POST "$BASE/api/auth/register" \
  -H 'Content-Type: application/json' \
  --data-binary '{"name":"أحمد","email":"you@example.com","password":"Test12345","role":"client"}'

# يجب أن يُرجع 403 EMAIL_NOT_VERIFIED
curl -s -X POST "$BASE/api/auth/login" \
  -H 'Content-Type: application/json' \
  --data-binary '{"email":"you@example.com","password":"Test12345"}'
```

---

## 7. حل المشاكل

| العرض | السبب والحل |
|---|---|
| `MODULE_NOT_FOUND` عند الإقلاع | حزمة ناقصة في `dependencies` — نفّذ `npm install <pkg> --save` وأعد النشر |
| `[config] Missing required environment variable` | المتغير غير مضبوط على Render |
| فشل الاتصال بالقاعدة / `IP not whitelisted` | Atlas → Network Access → اسمح بـ `0.0.0.0/0` |
| `authentication failed` | كلمة مرور Atlas خاطئة، أو تحتوي رموزاً تحتاج ترميز URL |
| رسائل التأكيد لا تصل | النطاق غير موثّق في Resend والمستلم ليس بريد حسابك — راجع القسم 2 |
| `403 You can only send testing emails` | نفس السبب أعلاه |
| رابط التأكيد يشير إلى `localhost` | `BASE_URL` غير مضبوط على Render |
| `404` على `/verify-email` | `pagesRouter` يجب أن يُركَّب على `/` في `src/app.js` |
| العربية تظهر `????` | تحقق من عدم وجود وسيط يغيّر الترميز — الصفحات تُرسل `charset=utf-8` |
| `500` عند تسجيل الدخول | `JWT_SECRET` غير مضبوط |
| الخدمة تنام ثم تستغرق 50 ثانية | طبيعي في الخطة المجانية لـ Render — ترقية للخطة المدفوعة |
| `429 TOO_MANY_REQUESTS` أثناء الاختبار | حدود الطلبات — انتظر 15 دقيقة أو ارفع `RATE_LIMIT_AUTH_MAX` |
| المستخدمون القدامى لا يستطيعون الدخول | حقل `isVerified` غير موجود — نفّذ أمر الترقية في README القسم 12 |

---

## 8. صيانة دورية

### إنهاء الاشتراكات المنتهية

الاشتراكات تبقى بحالة `active` في القاعدة حتى تُحدَّث، رغم أن منطق الوصول
يحسبها منتهية فوراً بناءً على `endsAt`. لتنظيف الحالات:

```
POST /api/admin/maintenance/expire-subscriptions
```

شغّلها يدوياً من لوحة المشرف، أو اربطها بـ **Render Cron Job** يومياً:

```bash
curl -X POST https://your-service.onrender.com/api/admin/maintenance/expire-subscriptions \
  -H "Authorization: Bearer <ADMIN_TOKEN>"
```

### النسخ الاحتياطي

MongoDB Atlas يأخذ نسخاً تلقائية في الخطط المدفوعة. في الخطة المجانية
استخدم:

```bash
mongodump --uri="$MONGODB_URI" --out=./backup-$(date +%F)
```

### ملاحظة على قرص Render

قرص Render **مؤقت**: أي ملف يُكتب محلياً يُفقد عند إعادة النشر. لذلك:

- لا تستخدم SQLite أو تخزيناً على الملفات.
- رفع الملفات (الصور والمستندات) يحتاج خدمة خارجية مثل Cloudflare R2 أو
  AWS S3 — راجع القسم 11 في README.
