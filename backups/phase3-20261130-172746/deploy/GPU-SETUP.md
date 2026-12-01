# تشغيل النموذج الداخلي على خادم GPU

هذا الدليل يأخذك من خادم GPU فارغ إلى «بنّاء» تبني التطبيقات بنموذج حقيقي على خادمك، ثم يشغّل اختبارات المرحلة الثالثة ويحفظ تقريرها.
**لا تُعتبر المرحلة الثالثة مكتملة إلا بعد الخطوة 7 ونجاح التقرير.**

## النماذج المعتمدة (أوزان رسمية من Qwen، رخصة Apache-2.0، نسخ FP8)

| الملف | النموذج | حجم الأوزان | العتاد المناسب |
|---|---|---|---|
| A1 | `Qwen/Qwen3-Coder-Next-FP8` | نحو 77 GiB | بطاقة واحدة بذاكرة 96 GB أو أكثر (مثل RTX PRO 6000 96GB، H200). السياق محدود (32K) |
| A2 | `Qwen/Qwen3-Coder-Next-FP8` | نحو 77 GiB | بطاقتان أو أكثر بمجموع 150 GB أو أكثر (مثل 2× H100 80GB) |
| B | `Qwen/Qwen3-Coder-30B-A3B-Instruct-FP8` | نحو 31 GiB | بطاقة واحدة بذاكرة 40–95 GB (مثل L40S 48GB، A100/H100 80GB) |

- يتطلب كلا النموذجين vLLM بإصدار 0.15.0 أو أحدث.
- **تصحيح لتوصية سابقة:** نسخة FP8 من Qwen3-Coder-Next لا تتسع في بطاقة واحدة بذاكرة 80 GB. على H100 أو A100 بذاكرة 80 GB استخدم الملف B، أو بطاقتين بالملف A2.
- بطاقات Ampere (A100) لا تدعم FP8 مباشرة، وقد يكون التشغيل عليها أبطأ. قِس السرعة قبل اعتمادها.

## 1. افحص الخادم
```bash
git clone <مستودع بنّاء> bannaa && cd bannaa     # أو فك ملف bannaa-phase3.zip
bash deploy/preflight.sh
```
الأداة لا تثبّت شيئاً، بل تقرأ الجهاز فقط: البطاقات وذاكرتها، والتعريفات، وDocker، ومساحة القرص، والاتصال بـ Hugging Face. ثم **تطبع الملف المناسب** لعتادك، وتحفظ تقريرها في `preflight-report.txt`.

## 2. ثبّت ما ينقص (إن أشار إليه الفحص)
- تعريف NVIDIA مناسب لبطاقتك.
- Docker مع إضافة compose.
- NVIDIA Container Toolkit:
  ```bash
  sudo nvidia-ctk runtime configure --runtime=docker && sudo systemctl restart docker
  docker run --rm --gpus all ubuntu nvidia-smi      # يجب أن يعرض البطاقات
  ```

## 3. الإعدادات
```bash
cp deploy/.env.example deploy/.env
cp server/config/models.example.json server/config/models.json
```
- في `deploy/.env`: انسخ أسطر الملف الذي اقترحه الفحص (`MODEL` و`SERVED_MODEL_NAME` و`TENSOR_PARALLEL_SIZE` و`MAX_MODEL_LEN` و`GPU_MEMORY_UTILIZATION`)، وضع قيماً عشوائية طويلة لكل من `VLLM_API_KEY` و`GPU_AGENT_TOKEN` و`ADMIN_PASSWORD`.
- في `server/config/models.json`: اجعل `model` للنموذج الداخلي مطابقاً لقيمة `SERVED_MODEL_NAME`.
- مفتاح Claude (`ANTHROPIC_API_KEY`) اختياري. بدونه تعمل المنصة بالنموذج الداخلي وحده.

## 4. التشغيل
```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
docker compose -f deploy/docker-compose.yml logs -f vllm
```
في أول تشغيل ينزّل vLLM الأوزان (عشرات الغيغابايتات)، ثم يحمّلها على البطاقة. انتظر حتى يظهر في السجل `Application startup complete`.

**الحماية:**
- vLLM غير مكشوف خارج شبكة Docker، ولا يقبل أي طلب دون `VLLM_API_KEY`.
- وكيل GPU يتطلب `GPU_AGENT_TOKEN`.
- المستخدمون لا يصلون إلى خادم GPU إلا عبر المنصة، بحساب يملك صلاحية «يستخدم النموذج الداخلي».

## 5. تحقق من لوحة التحكم
افتح `http://<الخادم>:8080/control` وادخل بحساب المدير. يجب أن ترى:
- النموذج الداخلي بحالة «يعمل».
- خادم GPU «متصل»، مع ذاكرة GPU الفعلية من `nvidia-smi`.
- في قسم «موارد الخادم»: قراءات vLLM (الطلبات الجارية، وذاكرة KV، والرموز المولّدة).

إن ظهر «لا توجد قراءات GPU»، فالوكيل لا يرى البطاقة. تحقق من سطر `capabilities: [utility]` في ملف compose.

## 6. (اختياري) فحص التطبيقات في متصفح
تستطيع اختبارات المرحلة الثالثة فتح كل تطبيق مولّد في Chromium وعدّ أخطائه البرمجية الفعلية. لذلك تحتاج Node.js 22.13 أو أحدث على الخادم، مع:
```bash
cd server && npm i playwright && npx playwright install --with-deps chromium
```
بدون ذلك يكتب التقرير «browser skipped»، ولا يحسب الفحص ناجحاً.

## 7. اختبارات المرحلة الثالثة على النموذج الحقيقي
من الخادم نفسه (افتح منفذ vLLM للجهاز المحلي فقط، أو شغّل الأمر داخل الشبكة):
```bash
cd server
VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=Qwen/Qwen3-Coder-Next-FP8 VLLM_API_KEY=<المفتاح> npm run test:phase3
```
أو داخل حاوية المنصة، بلا متصفح:
```bash
docker compose -f deploy/docker-compose.yml exec bannaa sh -c \
  'VLLM_URL=http://vllm:8000/v1 VLLM_MODEL=$SERVED_MODEL_NAME REPORT_DIR=/data/reports node test-live/phase3.js'
```

**الاختبارات:**
- **اختبار تمهيدي:** سؤال حسابي يتحقق من أن النموذج حقيقي ويجيب.
- **الاختبار 1:** بناء تطبيق عربي كامل.
- **الاختبار 2:** بناء موقع إنجليزي كامل.
- **الاختبار 3:** إصلاح أخطاء برمجية حقيقية.
- **الاختبار 4:** تعديل مشروع موجود.
- **الاختبار 5:** إيقاف عملية بناء في منتصفها ثم استكمالها.
- **الاختبار 6:** التحويل من النموذج الخارجي إلى الداخلي. يستخدم Anthropic API الحقيقي بمفتاح غير صالح عمداً، فيُرفض الطلب قبل أي توليد، **فلا يُستهلك أي رصيد**.
- **الاختبار 7:** استمرار المنصة حين تنقطع الخدمة الخارجية.

**النتائج** تُحفظ في `reports/phase3-<الوقت>/`، وفيها:
- `report.md` و`report.json`.
- التطبيقات المولّدة ولقطاتها في `apps/`.
- قراءات GPU ومقاييس vLLM قبل الاختبار وبعده.

**أرسل مجلد التقرير كاملاً لمراجعته.**
