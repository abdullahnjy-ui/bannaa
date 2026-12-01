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
| role | `subscriber` مشترك (الافتراضي لكل تسجيل جديد) أو `admin` مدير — لا قيمة غيرهما، والقاعدة نفسها ترفض غيرهما |
| status | `active` فعّال، `disabled` موقوف |
| can_build / can_use_external / can_use_internal | صلاحيات البناء والنماذج |
| limits | حدود خاصة بهذا الحساب (JSON) تتقدّم على حدود الباقة |
| lang, created, updated, last_login | |

### sessions — جلسات الدخول
`token_hash` (بصمة الرمز فقط)، `user_id`، `created`، `expires`، `ip`، `ua`. الرمز نفسه في كوكي HttpOnly.

### verifies — روابط تفعيل البريد
رمز لمرة واحدة صالح 48 ساعة؛ أحدث رابط فقط يعمل. العمود `users.email_verified` (0 للمسجّل الجديد، والحسابات القديمة تُعدّ مفعّلة).

### resets — روابط استعادة كلمة المرور
رمز لمرة واحدة صالح 30 دقيقة.

### plans — الباقات (يحددها المدير)
`id`، `name`، `description`، `price`، `currency`، `period_days`، `limits` (JSON: buildsPerDay، buildsPerHour، tokensPerMonth، maxSites، storageMB، maxDomains، concurrent)، `engines` (المحركات المسموحة، فارغ = الكل)، `active` (معروضة)، `sort`، `created`، `updated`.

### subscriptions — الاشتراكات
`id`، `user_id`، `plan_id`، `status` (`pending` بانتظار الدفع، `active`، `expired`، `ended` أنهاه المدير، `cancelled`، `rejected`)، `price`/`currency`/`period_days` (كما كانت عند الطلب)، `ref` (رقم الطلب BN-…)، `payer_note`، `admin_note`، `requested`، `started`، `expires` (تاريخ الانتهاء)، `decided_by`، `reminded`، `updated`.

### invoices — الفواتير
`id`، `number` (INV-سنة-تسلسل)، `user_id`، `subscription_id`، `plan_name`، `amount`، `currency`، `status`، `period_start`، `period_end`، `issued`، `issued_by`. تُصدر تلقائياً عند تأكيد الدفع أو تعيين المدير لباقة.

### usage — الاستهلاك اليومي
`user_id`، `day`، `builds`، توكنات الإدخال والإخراج للنماذج الخارجية والداخلية.

### security — سجل الأمان والتدقيق
كل دخول وخروج وتغيير صلاحية وتعيين باقة وإيقاف حساب، بالوقت والعنوان ومن فعله.

### user_keys — مفتاح المشترك الخاص
`user_id`، `provider` (anthropic)، `enc` (المفتاح مشفّراً بـ AES-256-GCM)، `hint` (آخر 4 أحرف)، `last_check`، `last_ok`، `last_error`. سر التشفير: `BANNAA_SECRET` إن وُجد، وإلا ملف `secret.key` في مجلد البيانات (على القرص الدائم؛ احتفظ به مع النسخة الاحتياطية).

### kv — إعدادات المنصة
التسجيل مفتوح/مغلق، الحدود الافتراضية، إعدادات الاشتراك والدفع، إعدادات البريد (المفتاح لا يُرسل للمتصفح أبداً).

## مفتاح المشترك الخاص
- المشترك يلصق مفتاح Anthropic في صفحة الباقات ← «مفتاحك الخاص»؛ يُجرَّب مجاناً (قائمة النماذج) ثم يُحفظ مشفّراً ولا يُعرض مرة أخرى، ولا يراه المدير (يرى فقط أن لديه مفتاحاً).
- كل بنائه (والتحليل في النواة الذكية) يمر بمسار خاص لا يحمل إلا مفتاحه: إن فشل (رصيد منتهٍ أو مفتاح ملغى) يتوقف البناء برسالة واضحة، **ولا يُستخدم مفتاح المنصة أبداً**.
- توكناته لا تُحسب من حد الذكاء الاصطناعي في باقته؛ حد عمليات البناء اليومية يبقى.
- باقة «بمفتاح المشترك» (خيار في محرر الباقات): لا يبني المشترك فيها حتى يضيف مفتاحه.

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
- `/#projects` «مشاريعي»: مشاريع المشترك وحده (معاينة، تعديل، فتح المنشور، حذف).
- `/editor` المحرر المتقدم: **للأدمن فقط** (مساحة عمل الأدمن). المشترك يُحوَّل إلى «مشاريعي»، والزائر إلى الصفحة الرئيسية.
- `/control` الإعدادات المتقدمة (النماذج، الأمان، السجلات، السحابة) — للأدمن فقط.

## API الإدارة
`GET /api/admin/members?q=` · `GET /api/admin/invoices` · `POST|DELETE /api/admin/users/{id}/plan {planId, days}` · `PUT /api/admin/users/{id} {status, role, ...}` · `POST /api/admin/users/{id}/reset-link` · `DELETE /api/admin/users/{id}` (حذف مشترك نهائياً: الحساب والجلسات والمفتاح والاشتراكات والمشاريع والتطبيقات المنشورة والنسخ والذاكرة؛ الفواتير تبقى كسجل مالي؛ المدير لا يُحذف قبل إلغاء إدارته، ولا يحذف أحد نفسه) · `GET|POST /api/admin/plans` · `PUT|DELETE /api/admin/plans/{id}` · `GET /api/admin/subscriptions` · `POST /api/admin/subscriptions/{id}/approve|reject` · `PUT /api/admin/billing` · `GET|PUT /api/admin/mail` · `POST /api/admin/mail/test` · `GET|PUT /api/admin/platform`.

## عزل البيانات (Strict Multi-Tenancy)

### 1. كل صف مربوط بصاحبه
كل جدول يخص مشتركاً فيه عمود `user_id`: `subscriptions`، `invoices`، `user_keys`، `usage`، `sessions`، `resets`، `build_events`، `sites`، `domains`، `backups`، `publish_log`، `core_runs`، `memory_items`. (العمود القديم `owner_id` يُعاد تسميته تلقائياً إلى `user_id` عند أول تشغيل دون فقد أي صف.)

### الجداول الأساسية (SQL كما تُنشأ فعلاً)
```sql
CREATE TABLE users(
  id TEXT PRIMARY KEY,                       -- u + 16 حرفاً عشوائياً، فريد
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL, pass TEXT NOT NULL,    -- scrypt
  role TEXT NOT NULL DEFAULT 'subscriber' CHECK(role IN ('admin','subscriber')),
  status TEXT NOT NULL DEFAULT 'active', ...);

-- حماية إضافية تعمل حتى في قواعد بيانات قديمة لا تحمل CHECK
CREATE TRIGGER users_role_ins BEFORE INSERT ON users WHEN NEW.role NOT IN ('admin','subscriber')
  BEGIN SELECT RAISE(ABORT, 'role must be admin or subscriber'); END;
CREATE TRIGGER users_role_upd BEFORE UPDATE OF role ON users WHEN NEW.role NOT IN ('admin','subscriber')
  BEGIN SELECT RAISE(ABORT, 'role must be admin or subscriber'); END;

CREATE TABLE subscriptions(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, plan_id TEXT NOT NULL, status TEXT NOT NULL,
  price REAL NOT NULL, currency TEXT NOT NULL, period_days INTEGER NOT NULL, ref TEXT NOT NULL,
  payer_note TEXT NOT NULL DEFAULT '', admin_note TEXT NOT NULL DEFAULT '',
  requested INTEGER NOT NULL, started INTEGER, expires INTEGER, decided_by TEXT,
  reminded INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL);

CREATE TABLE invoices(
  id TEXT PRIMARY KEY, number TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, subscription_id TEXT NOT NULL,
  plan_name TEXT NOT NULL, amount REAL NOT NULL, currency TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'paid',
  period_start INTEGER NOT NULL, period_end INTEGER NOT NULL, issued INTEGER NOT NULL, issued_by TEXT);

CREATE TABLE user_keys(                      -- البيانات الخاصة: مفتاح المشترك مشفّراً
  user_id TEXT PRIMARY KEY, provider TEXT NOT NULL, enc TEXT NOT NULL, hint TEXT NOT NULL,
  created INTEGER NOT NULL, updated INTEGER NOT NULL, last_check INTEGER, last_ok INTEGER, last_error TEXT);

CREATE TABLE sites(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, ...);
```

### قواعد الخادم (تُفرض في الـ Backend، لا في الواجهة)
- هوية المستخدم تُؤخذ **فقط** من جلسة الدخول (كوكي HttpOnly ← `sessions.token_hash`)، ولا يُقبل `user_id` أو `role` من جسم الطلب أبداً.
- كل استعلام للمشترك مقيّد بصاحبه:
  ```sql
  SELECT * FROM invoices      WHERE user_id = :current_user_id ORDER BY issued DESC;
  SELECT * FROM subscriptions WHERE id = :id AND user_id = :current_user_id;
  UPDATE subscriptions SET status='cancelled' WHERE id = :id AND user_id = :current_user_id AND status='pending';
  ```
- الدالة الموحّدة `billing.owned(table, id, user)`: تبحث بـ `id AND user_id`؛ إن لم تجد الصف وكان موجوداً لمشترك آخر ← **403 Forbidden** مع تسجيل `forbidden_access` في سجل الأمان؛ إن لم يكن موجوداً أصلاً ← 404. المدير وحده يتجاوز شرط `user_id`.
- نفس القاعدة على عمليات البناء (`/api/jobs/{id}` والاستئناف والإلغاء) والمواقع المنشورة والنسخ الاحتياطية والنطاقات.

### المشاريع
- كل مشروع محفوظ في مجلد صاحبه فقط: `projects/<user_id>/<project_id>/` (الملف `project.json` وكل الإصدارات). لا توجد قائمة مشتركة.
- كل طلبات المشاريع (عرض، تعديل، إصدارات، حفظ، أرشفة، عمليات البناء) تبحث في مجلد المستخدم الحالي فقط؛ رقم مشروع موجود لدى مشترك آخر ← **403** ويُسجَّل.
- يمكن لمشتركَين أن يملكا مشروعين بالرقم نفسه دون أي تداخل.
- **ذاكرة البناء الذكية:** القوالب والمكوّنات والإصلاحات التي تتعلّمها المنصة من مشاريع مشترك تُعرض له وحده. لا يمكن مشاركتها مع غيره ولو من المدير؛ المشاركة متاحة فقط لقوالب المنصة نفسها (بلا مالك). العناصر التي كانت مشتركة سابقاً أُعيدت خاصة تلقائياً.
- **المواقع المنشورة** تعمل في أصل معزول (CSP sandbox): بلا كوكيز وبلا اتصال شبكي، فلا يستطيع موقع منشور قراءة حساب من يزوره.

### من يرى بيانات المشترك؟
| الجهة | ماذا ترى | لماذا |
|---|---|---|
| المشترك نفسه | كل بياناته ومشاريعه | — |
| المشتركون الآخرون | لا شيء | عزل كامل (أعلاه) |
| المدير (مالك المنصة) | المشاريع عند الحاجة للدعم؛ كل فتح يُسجَّل `admin_viewed_project` | إدارة المنصة |
| مزوّد الذكاء الاصطناعي (Anthropic، وOpenRouter إن فُعّل احتياطاً) | وصف الطلب والكود أثناء البناء فقط | لا يمكن البناء بدونه؛ مع «مفتاحك الخاص» يمر عبر حساب المشترك نفسه |
| مزوّد البريد | البريد ونص الرسالة (استعادة كلمة المرور، الاشتراك) | الإرسال |
| Render | القرص الذي يحفظ البيانات | الاستضافة |
| زوّار الإنترنت | فقط ما ينشره المشترك بنفسه | باختياره |

لا تُباع البيانات ولا تُرسل لأي جهة أخرى، ولا توجد أدوات تتبّع أو إعلانات في المنصة.

### 2. منع التلاعب بالروابط (IDOR)
| الطلب | صاحبه | مشترك آخر | غير موجود |
|---|---|---|---|
| `GET/PUT /api/projects/{id}` والإصدارات والأرشفة | 200 | **403** | 404 |
| `GET /api/subscriptions/{id}` | 200 | **403** | 404 |
| `POST /api/subscriptions/{id}/cancel` | 200 | **403** | 404 |
| `GET /api/invoices/{id}` | 200 | **403** | 404 |
| `GET/POST /api/jobs/{id}…` | 200 | **403** | 404 |
| مواقع `/api/cloud/sites/{id}…` | 200 | **403** | 404 |

### 3. حماية الأدمن
- `role` قيمتان فقط، الافتراضي `subscriber`. التسجيل وتعديل الملف الشخصي يتجاهلان أي `role` مرسَل؛ تغييره ممكن فقط من مدير عبر `PUT /api/admin/users/{id}`.
- **حارس الواجهات البرمجية:** كل `/api/admin/*` تمر بـ `requireAdmin` ← غير المدير يحصل على 403 ويُسجَّل `admin_denied`.
- **حارس الصفحات:** `/editor`، `/index.html`، `/admin`، `/admin/*`، `/control`، `/control.html` ← المشترك يُطرد فوراً بتحويل 302 إلى `/#dashboard`، والزائر إلى `/`. وفي الواجهة: فتح `#admin` لغير المدير يعيده إلى لوحته.

### 4. لماذا ليس Supabase RLS؟
بنّاء يستخدم SQLite مدمجة (لا خدمة مدفوعة إضافية). SQLite لا تملك RLS، لذلك الضمان = قيود القاعدة (CHECK + Triggers) + الشرط الإلزامي `user_id` في كل استعلام بالخادم + اختبارات آلية (`server/test/isolation.test.js`). لو نُقلت المنصة يوماً إلى Postgres/Supabase فهذه السياسات المكافئة:
```sql
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_rows ON subscriptions FOR ALL
  USING (user_id = auth.uid() OR EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid() AND u.role = 'admin'))
  WITH CHECK (user_id = auth.uid() OR EXISTS (SELECT 1 FROM users u WHERE u.id = auth.uid() AND u.role = 'admin'));
-- كرّرها لـ invoices و user_keys و sites ...
-- ومنع المشترك من ترقية نفسه:
CREATE POLICY self_update ON users FOR UPDATE USING (id = auth.uid())
  WITH CHECK (id = auth.uid() AND role = (SELECT role FROM users WHERE id = auth.uid()));
```

### الاختبارات
`node --test test/*.test.js` ← 112 اختباراً ناجحاً، منها 6 للعزل: user_id فريد وموجود في كل جدول، 403 عند تغيير الرقم في الرابط، طرد المشترك من صفحات وواجهات الأدمن وتجاهل `role` من النموذج، رفض القاعدة لأي دور آخر وترحيل القواعد القديمة دون فقد بيانات، عزل المشاريع (403 ورقم مشروع مكرر لدى مشتركَين)، وعدم ظهور ذاكرة مشترك لغيره.

## تفعيل البريد
- عند التسجيل تُرسل رسالة «فعّل حسابك في منصة بنّاء» إلى بريد المشترك، فيها رابط `/?verify=…` صالح 48 ساعة ولمرة واحدة.
- قبل التفعيل **لا دخول إطلاقاً**: التسجيل لا ينشئ جلسة، وتسجيل الدخول يُرفض (403 `email_not_verified`)، وأي جلسة قديمة لحساب غير مفعّل لا تُقبل. تظهر للمشترك رسالة «تحقّق من بريدك» وزر «أعد إرسال رسالة التفعيل» (3 مرات في الساعة لكل بريد، والرد نفسه لأي بريد كي لا يُكشف وجود الحسابات).
- فتح الرابط من البريد يفعّل الحساب ويسجّل الدخول مباشرة. بريد وهمي = لا رابط = لا حساب قابل للاستخدام.
- فتح رابط استعادة كلمة المرور يفعّل البريد أيضاً (لأنه يثبت ملكية البريد).
- الأدمن: في قائمة المشتركين شارة «البريد غير مفعّل» وزرّا «إرسال رسالة التفعيل» و«تفعيل يدوي». وفي «إعدادات المنصة» خيار «تفعيل البريد للمشتركين الجدد» (مطلوب/غير مطلوب)، مع تنبيه إن كان مطلوباً والبريد غير مُعدّ.
- إن لم يكن البريد مُعدّاً لا تدّعي المنصة الإرسال: تقول ذلك صراحة للمشترك وللأدمن.
- API: `POST /api/auth/verify {token}` · `POST /api/auth/verify/resend {email}` · `POST /api/admin/users/{id}/activation` · `POST /api/admin/users/{id}/verify` · `PUT /api/admin/platform {emailVerification}`.

## منع التحايل (مجاني)
- **البريد المؤقت:** يُرفض التسجيل بنطاقات البريد المؤقت المعروفة (`server/config/disposable_domains.txt`، 128 نطاقاً، والنطاقات الفرعية تُحظر معها)، ويستطيع الأدمن إضافة نطاقات من «إعدادات المنصة». يُسجَّل `signup_disposable`.
- **التجربة المجانية:** مرة لكل حساب (كما كانت)، **ومرة لكل جهاز** (كوكي `bannaa_dev` عشوائي HttpOnly يُعطى عند أول فتح للموقع)، **و3 حسابات كحد أقصى من نفس الشبكة خلال 30 يوماً** (قابل للتعديل؛ 0 = بلا حد). الرفض يُسجَّل `trial_refused`. الأدمن يستطيع دائماً تعيين التجربة لأي مشترك يدوياً.
- **الخصوصية:** لا يُحفظ عنوان IP ولا رقم الجهاز كما هما، بل بصمة مملّحة (SHA-256) في الجدول `trial_claims`.
- حد التسجيل: 5 حسابات جديدة في الساعة من نفس الشبكة.
