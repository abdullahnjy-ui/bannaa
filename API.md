# مرجع الواجهة البرمجية

**العنوان الأساسي:** `https://your-service.onrender.com/api`

## صيغة الاستجابة

كل نقاط النهاية تُرجع نفس الشكل، فلا تحتاج الواجهة لمعالجة خاصة لكل مسار:

```json
// نجاح
{ "success": true, "code": "OK", "message": "…", "data": {…}, "meta": {…} }

// فشل
{ "success": false, "code": "EMAIL_NOT_VERIFIED", "message": "رسالة عربية للمستخدم", "fields": {…} }
```

- `code` ثابت بالإنجليزية — **اعتمد عليه في منطق الواجهة**، لا على نص الرسالة.
- `message` عربي وجاهز للعرض مباشرة للمستخدم.
- `fields` يظهر مع `VALIDATION_ERROR`: خريطة اسم الحقل → رسالة الخطأ.

## المصادقة

أرسل الرمز في ترويسة:

```
Authorization: Bearer <token>
```

أو اعتمد على كوكي `token` (httpOnly) التي يضبطها تسجيل الدخول تلقائياً.

## الترقيم (Pagination)

نقاط النهاية التي تُرجع قوائم تقبل `?page=1&limit=20` وتُرجع:

```json
"meta": { "total": 57, "page": 1, "limit": 20, "pages": 3, "hasNext": true, "hasPrev": false }
```

## رموز الحالة المهمة

| الرمز | المعنى |
|---|---|
| `EMAIL_NOT_VERIFIED` | 403 — البريد غير مؤكد، اعرض زر إعادة الإرسال |
| `ACCOUNT_SUSPENDED` | 403 — الحساب موقوف |
| `SUBSCRIPTION_REQUIRED` | 403 — لا اشتراك نشط، وجّه لصفحة الاشتراكات |
| `PLAN_LIMIT_REACHED` | 403 — بلغ حد الخطة، اعرض الترقية |
| `VALIDATION_ERROR` | 400 — راجع `fields` |
| `PERMISSION_DENIED` | 403 — لا صلاحية على هذا العنصر |
| `TOKEN_EXPIRED` | 401 — انتهت الجلسة، أعد التوجيه لتسجيل الدخول |
| `TOO_MANY_REQUESTS` | 429 — راجع `retryAfterSeconds` |

---

## 1. المصادقة — `/api/auth`

| الطريقة | المسار | الوصول | الوصف |
|---|---|---|---|
| `POST` | `/register` | عام | إنشاء حساب وإرسال رابط التأكيد |
| `GET` | `/verify-email?token=` | عام | تأكيد البريد (استجابة JSON) |
| `POST` | `/login` | عام | تسجيل الدخول (يُحجب إن لم يُؤكَّد البريد) |
| `POST` | `/logout` | عام | حذف كوكي الجلسة |
| `GET` | `/me` | مُصادَق | المستخدم + الاشتراك + الاستهلاك + الصلاحيات |
| `POST` | `/resend-verification` | عام | إعادة إرسال رابط التنشيط (فاصل 60 ثانية) |
| `POST` | `/forgot-password` | عام | إرسال رابط إعادة التعيين |
| `POST` | `/reset-password` | عام | تعيين كلمة مرور جديدة بالرمز |
| `POST` | `/change-password` | مُصادَق | تغيير كلمة المرور (ينهي الجلسة) |
| `PATCH` | `/profile` | مُصادَق | تحديث الاسم/الجوال/المدينة/الشركة |

> صفحة التأكيد بـ HTML عربي موجودة على **`GET /verify-email`** (خارج `/api`)
> — وهذا ما يُرسل في البريد.

**مثال التسجيل**

```bash
curl -X POST "$BASE/api/auth/register" -H 'Content-Type: application/json' \
  --data-binary '{
    "name": "أحمد الزهراني",
    "email": "ahmed@example.com",
    "password": "Binaa2026x",
    "role": "contractor",
    "phone": "0512345678",
    "city": "الرياض",
    "companyName": "مؤسسة البناء المتقن"
  }'
```

`role` يقبل: `client` · `contractor` · `engineer` · `supplier`
(لا يمكن طلب `admin` من هذه النقطة).

**التعامل مع حجب الدخول في الواجهة**

```js
const res = await fetch('/api/auth/login', { /* … */ });
const data = await res.json();

if (data.code === 'EMAIL_NOT_VERIFIED') {
  showResendButton(data.email);   // POST /api/auth/resend-verification
  return;
}
if (!data.success) return showError(data.message);

localStorage.setItem('token', data.data.token);
```

---

## 2. الاشتراكات — `/api/subscriptions`

| الطريقة | المسار | الوصول | الوصف |
|---|---|---|---|
| `GET` | `/plans` | عام | الخطط النشطة المتاحة لدور المستخدم |
| `GET` | `/me` | مُصادَق | الاشتراك الحالي + حالة الوصول + الاستهلاك |
| `GET` | `/usage` | مُصادَق | الاستهلاك فقط (لعنصر واجهة خفيف) |
| `GET` | `/history` | مُصادَق | كل اشتراكات المستخدم |
| `POST` | `/request` | مؤكَّد | طلب خطة (يُنشئ طلباً `pending`) |
| `POST` | `/:id/cancel` | مالك الاشتراك | إلغاء طلب أو اشتراك نشط |

`GET /me` يُرجع `access` بالشكل:

```json
{
  "allowed": true,
  "state": "grace",
  "message": "انتهت صلاحية اشتراكك. لديك 2 يوم كمهلة سماح…",
  "daysRemaining": -1,
  "inGrace": true
}
```

`state` من: `no_subscription` · `pending` · `rejected` · `cancelled` ·
`active` · `grace` · `expired`.

---

## 3. المشاريع — `/api/projects`

| الطريقة | المسار | الوصول | الوصف |
|---|---|---|---|
| `GET` | `/` | مؤكَّد | قائمة مفلترة (`status`, `type`, `city`, `q`, `archived`, `sort`) |
| `POST` | `/` | `client` | إنشاء مشروع (يفرض حد الخطة) |
| `GET` | `/:id` | عضو المشروع | التفاصيل + المراحل + ملخص المهام + صحة الجدول |
| `PATCH` | `/:id` | المالك/العضو | تحديث جزئي |
| `PATCH` | `/:id/status` | المالك/العضو | تغيير الحالة (يتحقق من الانتقالات المسموحة) |
| `DELETE` | `/:id` | المالك | أرشفة (ليس حذفاً) — تُفرَج حصة الخطة |
| `POST` | `/:id/restore` | المالك | استعادة من الأرشيف |
| `POST` | `/:id/team` | المالك | إضافة عضو |
| `DELETE` | `/:id/team/:userId` | المالك | إزالة عضو |
| `GET` | `/:id/stats` | عضو المشروع | إحصاءات: الإنجاز، الميزانية، التوريد |
| `GET` | `/meta/options` | مؤكَّد | قيم القوائم المنسدلة (أنواع، حالات، مدن) |

**انتقالات حالة المشروع المسموحة**

```
draft       → planning, cancelled
planning    → tendering, in_progress, on_hold, cancelled
tendering   → in_progress, planning, cancelled
in_progress → on_hold, completed, cancelled
on_hold     → in_progress, cancelled
completed   → (نهائية)
cancelled   → (نهائية)
```

---

## 4. التنفيذ: المراحل والمهام والتقارير

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/api/projects/:projectId/phases` | المراحل + تحقق الأوزان + المتأخرة |
| `POST` | `/api/projects/:projectId/phases` | إضافة مرحلة |
| `PATCH` | `/api/phases/:id` | تحديث مرحلة (يعيد حساب إنجاز المشروع) |
| `DELETE` | `/api/phases/:id` | حذف (يُرفض إن كانت لها مهام) |
| `POST` | `/api/projects/:projectId/phases/reorder` | ترتيب جماعي |
| `GET` | `/api/projects/:projectId/tasks` | المهام + ملخص على مستوى المشروع |
| `POST` | `/api/projects/:projectId/tasks` | إضافة مهمة |
| `PATCH` | `/api/tasks/:id` | تحديث (المسؤول عنها يستطيع دائماً) |
| `DELETE` | `/api/tasks/:id` | حذف |
| `GET` | `/api/projects/:projectId/reports` | تقارير التقدم |
| `POST` | `/api/projects/:projectId/reports` | تسجيل تقرير ميداني |
| `POST` | `/api/reports/:id/approve` | اعتماد (يحدّث نسبة إنجاز المرحلة) |
| `POST` | `/api/reports/:id/reject` | رفض مع سبب |

**ملاحظات على المنطق**

- أوزان المراحل يجب أن تجمع 100%. إن لم تفعل، النظام يحسب النسبة **نسبياً**
  ويُرجع تحذيراً في `meta.warning` بدل أن يرفض.
- التقرير **لا يحدّث** نسبة الإنجاز الرسمية حتى يُعتمد — وهذا مقصود: مقدّم
  التقرير لا يستطيع اعتماد تقريره بنفسه (`CANNOT_SELF_APPROVE`).
- لا يمكن تسجيل نسبة إنجاز أقل من المسجَّلة حالياً (`PROGRESS_REGRESSION`).
- تقرير واحد لكل مرحلة في اليوم (`REPORT_ALREADY_EXISTS`).

---

## 5. المناقصات — `/api/tenders`

| الطريقة | المسار | الوصول | الوصف |
|---|---|---|---|
| `GET` | `/` | مؤكَّد | قائمة (`scope`: `mine` / `available` / `all`) |
| `POST` | `/` | `client` | إنشاء مسودة (يفرض حد الخطة) |
| `GET` | `/:id` | مؤكَّد | التفاصيل + أهلية التقديم + فحص النشر |
| `PATCH` | `/:id` | المالك | تحديث (تُقفل الحقول التجارية بعد وصول عروض) |
| `POST` | `/:id/publish` | المالك | النشر (يتحقق من الاكتمال، يرسل الدعوات) |
| `POST` | `/:id/close` | المالك | إغلاق التقديم |
| `POST` | `/:id/cancel` | المالك | إلغاء + إشعار كل المتقدمين |
| `GET` | `/:id/bids` | المالك / المتقدم | العروض (مُغلقة قبل الموعد النهائي) |
| `POST` | `/:id/bids` | `contractor` | تقديم عرض (يفرض حد الخطة والتصنيف) |
| `GET` | `/:id/evaluation` | المالك | ترتيب موزون + إحصاءات + عروض شاذة |
| `POST` | `/:id/award` | المالك | الترسية (يرفض الباقي، يربط المقاول بالمشروع) |
| `POST` | `/:id/bids/:bidId/shortlist` | المالك | إضافة لقائمة مختصرة |

### العروض المُغلقة

قبل انتهاء الموعد النهائي، `GET /:id/bids` يُرجع لصاحب المناقصة أسماء
المتقدمين وتواريخ التقديم فقط — **بدون المبالغ** (`sealed: true`). هذا يمنع
تسريب أرقام منافس أثناء المنافسة.

### أسباب رفض تقديم العرض

| `code` | السبب |
|---|---|
| `TENDER_NOT_OPEN` | المناقصة مسودة/مغلقة/مُرساة/ملغاة |
| `DEADLINE_PASSED` | انتهى الموعد النهائي |
| `NOT_INVITED` | مناقصة بالدعوة والمقاول غير مدعو |
| `ALREADY_BID` | لديه عرض قائم (غير مسحوب) |
| `OWN_TENDER` | يحاول التقديم على مناقصته |
| `CLASSIFICATION_TOO_LOW` | درجة تصنيفه لا تكفي |

### ترتيب العروض

```
GET /api/tenders/:id/evaluation?weightPrice=0.7&weightDuration=0.3
```

النقاط **نسبية**: أرخص عرض يحصل على 1.0 في معيار السعر، وأسرع عرض على 1.0
في معيار المدة، ثم `score = wPrice × priceScore + wDuration × durationScore`.
تعادل النقاط يُحسم لصالح الأرخص. العروض الأقل من المتوسط بـ 25%+ تُعلَّم في
`outliers` (تحتاج 3 عروض على الأقل).

---

## 6. العروض — `/api/bids`

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/mine` | عروض المقاول الحالي (فلتر `status`) |
| `PATCH` | `/:id` | تعديل عرض قائم (قبل الموعد النهائي) |
| `POST` | `/:id/withdraw` | سحب العرض (يمكن التقديم مجدداً بعده) |

---

## 7. المواد والتكاليف — `/api/materials`

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/` | الكتالوج (العام + الخاص بالمستخدم) |
| `POST` | `/` | إضافة مادة خاصة |
| `PATCH` | `/:id` | تحديث (مواد الكتالوج العام للمشرف فقط) |
| `GET` | `/:id/price-history` | سجل الأسعار + نسبة التغير |
| `GET` | `/meta/options` | التصنيفات والوحدات |
| `POST` | `/estimate/area` | تقدير بالمساحة × الأدوار × تكلفة المتر |
| `POST` | `/estimate/boq` | جدول كميات بالخصومات والضريبة |
| `POST` | `/estimate/payment-certificate` | مستخلص بالمحتجزات والدفعة المقدمة |

**مثال: مستخلص**

```bash
curl -X POST "$BASE/api/materials/estimate/payment-certificate" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  --data-binary '{
    "contractValue": 1000000,
    "progressPercent": 30,
    "retentionPercent": 5,
    "previousPayments": 0
  }'
```

يُرجع:

```json
{
  "workExecuted": 300000,
  "retentionAmount": 15000,
  "cumulativeNet": 285000,
  "currentNet": 285000,
  "vatAmount": 42750,
  "amountDue": 327750,
  "isOverpaid": false
}
```

> إذا تجاوزت المستخلصات السابقة قيمة الأعمال المنفذة، يُرجع `isOverpaid:
> true` و `amountDue: 0` بدل مبلغ سالب.

---

## 8. الموردون — `/api/suppliers`

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/` | الدليل (فلاتر `city`, `category`, `q`) |
| `POST` | `/` | إضافة مورّد |
| `PATCH` | `/:id` | تحديث (موردو الدليل العام للمشرف فقط) |
| `POST` | `/:id/rate` | تقييم 1–5 |

---

## 9. أوامر الشراء — `/api/purchase-orders`

| الطريقة | المسار | الوصول | الوصف |
|---|---|---|---|
| `GET` | `/` | مُصادَق | القائمة (المورّد يرى الواردة إليه فقط) |
| `POST` | `/` | مشترٍ | إنشاء (يفرض حد الخطة) |
| `GET` | `/:id` | طرف في الأمر | التفاصيل |
| `PATCH` | `/:id` | المُنشئ | تحديث (البنود تُقفل بعد الإرسال) |
| `POST` | `/:id/send` | المُنشئ | إرسال للمورّد |
| `POST` | `/:id/confirm` | المورّد | تأكيد الأمر |
| `POST` | `/:id/receive` | المُنشئ | تسجيل الكميات المستلمة |
| `POST` | `/:id/cancel` | المُنشئ | إلغاء |

**دورة الحالة**

```
draft → sent → confirmed → partially_received → received
  ↘                ↘                ↘
            cancelled (في أي مرحلة قبل الاستلام الكامل)
```

> الإجماليات والضريبة تُحسب في الخادم من البنود عند كل حفظ. أي `total`
> مُرسل من العميل يُتجاهل.

---

## 10. الإشعارات — `/api/notifications`

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/` | القائمة (`unreadOnly`) + `meta.unreadCount` |
| `GET` | `/unread-count` | العدد فقط (لشارة الواجهة) |
| `POST` | `/:id/read` | تحديد كمقروء |
| `POST` | `/read-all` | تحديد الكل كمقروء |

> الإشعارات تُحذف تلقائياً بعد 90 يوماً (TTL index).

---

## 11. الإدارة — `/api/admin`

كل ما تحت هذا المسار يتطلب `role: admin`.

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/users` | المستخدمون (فلاتر `role`, `verified`, `suspended`, `q`) |
| `GET` | `/users/:id` | مستخدم + اشتراكاته + نشاطه |
| `POST` | `/users/:id/suspend` | إيقاف (بسبب إلزامي) |
| `POST` | `/users/:id/unsuspend` | إعادة تنشيط |
| `PATCH` | `/users/:id/role` | تغيير الدور (يحمي آخر مشرف) |
| `POST` | `/users/:id/verify` | تأكيد البريد يدوياً |
| `GET` | `/subscriptions` | الاشتراكات + `meta.pendingCount` |
| `POST` | `/subscriptions/:id/approve` | تفعيل (مع مدة ومبلغ اختياريين) |
| `POST` | `/subscriptions/:id/reject` | رفض مع سبب |
| `GET` | `/plans` | الخطط + عدد المشتركين النشطين |
| `POST` | `/plans` | إنشاء خطة |
| `PATCH` | `/plans/:id` | تحديث خطة |
| `POST` | `/contractor-profiles/:id/verify` | توثيق ملف شركة |
| `GET` | `/stats` | إحصاءات المنصة الكاملة |
| `GET` | `/audit` | سجل التدقيق (فلاتر `action`, `actor`, `entityType`) |
| `POST` | `/maintenance/expire-subscriptions` | تحديث حالة الاشتراكات المنتهية |

**حماية مدمجة في الإدارة**

- المشرف لا يستطيع إيقاف حسابه أو تغيير دوره.
- لا يمكن إيقاف حساب مشرف (يجب تغيير دوره أولاً).
- لا يمكن إزالة آخر مشرف في المنصة (`LAST_ADMIN`).
- التفعيل يُنهي أي اشتراك نشط آخر للمستخدم، فلا تتداخل فترتان.

---

## 12. الصحة والمراقبة

| الطريقة | المسار | الوصف |
|---|---|---|
| `GET` | `/health` | حالة الخدمة وقاعدة البيانات (بدون مصادقة) |
| `GET` | `/api/health` | نفسها بصيغة الاستجابة الموحّدة |

اضبط **Health Check Path** في Render على `/health`.

---

## 13. حدود الطلبات

| النطاق | الحد الافتراضي |
|---|---|
| عام على `/api` | 300 طلب / 15 دقيقة |
| المصادقة (دخول/تسجيل/إعادة تعيين) | 20 طلب / 15 دقيقة لكل (IP + بريد) |
| إرسال البريد | 10 / ساعة لكل (IP + بريد) |
| عمليات الكتابة | 40 / دقيقة لكل مستخدم |

التجاوز يُرجع `429` مع `retryAfterSeconds`. قابلة للضبط عبر
`RATE_LIMIT_*` في البيئة.
