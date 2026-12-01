# المستخدمون والصلاحيات والباقات — هيكل قاعدة البيانات

التقنية: Node.js 22 بلا مكتبات خارجية، وقاعدة بيانات SQLite مدمجة (`node:sqlite`) في الملف `bannaa.db` داخل `BANNAA_DATA` (على Render: `/var/data`). الجداول تُنشأ تلقائياً عند أول تشغيل.

## الجداول

### users — الحسابات
| العمود | المعنى |
|---|---|
| id | معرّف الحساب (`u` + 16 حرفاً) |
| email | البريد (فريد، بأحرف صغيرة) |
| name | الاسم |
| pass | كلمة المرور مشفّرة بـ scrypt (لا تُخزَّن كما هي أبداً) |
| role | `user` مستخدم عادي، `admin` مدير عام |
| status | `active` فعّال، `disabled` موقوف |
| can_build / can_use_external / can_use_internal | صلاحيات البناء والنماذج |
| limits | حدود خاصة بهذا الحساب (JSON) تتقدّم على حدود الباقة |
| lang, created, updated, last_login | |

### sessions — جلسات الدخول
`token_hash` (بصمة الرمز فقط)، `user_id`، `created`، `expires`، `ip`، `ua`. الرمز نفسه في كوكي HttpOnly.

### resets — روابط استعادة كلمة المرور
رمز لمرة واحدة صالح 30 دقيقة.

### plans — الباقات (يحددها المدير)
`id`، `name`، `description`، `price`، `currency`، `period_days`، `limits` (JSON: buildsPerDay، buildsPerHour، tokensPerMonth، maxSites، storageMB، maxDomains، concurrent)، `engines` (المحركات المسموحة، فارغ = الكل)، `active` (معروضة)، `sort`، `created`، `updated`.

### subscriptions — الاشتراكات
`id`، `user_id`، `plan_id`، `status` (`pending` بانتظار الدفع، `active`، `expired`، `ended` أنهاه المدير، `cancelled`، `rejected`)، `price`/`currency`/`period_days` (كما كانت عند الطلب)، `ref` (رقم الطلب BN-…)، `payer_note`، `admin_note`، `requested`، `started`، `expires` (تاريخ الانتهاء)، `decided_by`، `reminded`، `updated`.

### usage — الاستهلاك اليومي
`user_id`، `day`، `builds`، توكنات الإدخال والإخراج للنماذج الخارجية والداخلية.

### security — سجل الأمان والتدقيق
كل دخول وخروج وتغيير صلاحية وتعيين باقة وإيقاف حساب، بالوقت والعنوان ومن فعله.

### kv — إعدادات المنصة
التسجيل مفتوح/مغلق، الحدود الافتراضية، إعدادات الاشتراك والدفع، إعدادات البريد (المفتاح لا يُرسل للمتصفح أبداً).

## كيف تُطبَّق الصلاحيات
- **المدير فقط:** كل `/api/admin/*` تُرفض لغير المدير (403) وتُسجَّل في سجل الأمان؛ صفحة «الإدارة» لا تظهر لغيره.
- **حدود الحساب = الحدود الافتراضية ← حدود الباقة الفعّالة ← حدود خاصة بالحساب.**
- **المحركات:** محرك خارج الباقة يُرفض (403).
- **اشتراط الاشتراك** (إعداد): بدون باقة فعّالة يُرفض البناء (402)، والمدير مستثنى.
- **الانتهاء:** يُحسب من `expires`؛ تذكير قبل الانتهاء ورسالة عنده (فحص كل ساعة).
- **الحساب الموقوف** لا يستطيع الدخول (403).

## الصفحات
- `/` تسجيل الدخول وإنشاء حساب و«نسيت كلمة المرور» وتعيين كلمة مرور جديدة، ثم البناء.
- `/#plans` الباقات بمميزاتها وأسعارها، والاشتراك.
- `/#admin` لوحة الإدارة (للمدير فقط):
  - **المستخدمون والمشتركون:** كل الحسابات مع الباقة وتاريخ انتهائها؛ تعيين باقة بمدة تختارها، إنهاء الباقة، إيقاف/تفعيل الحساب، جعله مديراً، رابط كلمة مرور جديدة.
  - **الباقات والطلبات:** إضافة الباقات وتعديل أسعارها ومميزاتها، تأكيد طلبات الاشتراك، إعدادات الدفع.
  - **البريد والإعدادات:** مزوّد البريد ورسالة تجربة، التسجيل مفتوح/مغلق.
- `/control` الإعدادات المتقدمة (النماذج، الأمان، السجلات، السحابة).

## API الإدارة
`GET /api/admin/members?q=` · `POST|DELETE /api/admin/users/{id}/plan {planId, days}` · `PUT /api/admin/users/{id} {status, role, ...}` · `POST /api/admin/users/{id}/reset-link` · `GET|POST /api/admin/plans` · `PUT|DELETE /api/admin/plans/{id}` · `GET /api/admin/subscriptions` · `POST /api/admin/subscriptions/{id}/approve|reject` · `PUT /api/admin/billing` · `GET|PUT /api/admin/mail` · `POST /api/admin/mail/test` · `GET|PUT /api/admin/platform`.
