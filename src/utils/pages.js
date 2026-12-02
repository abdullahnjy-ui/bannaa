// src/utils/pages.js
// Standalone Arabic (RTL) HTML pages for links arriving from email, plus 404.
// Plain strings — no template engine required.

const config = require('../config/env');

const APP_NAME = config.app.nameAr;
const LOGIN_URL = config.app.loginUrl;

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const ICONS = {
  success: '<path d="M20 6 9 17l-5-5"/>',
  error: '<path d="M18 6 6 18M6 6l12 12"/>',
  warning: '<path d="M12 9v4M12 17h.01"/><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 8h.01M11 12h1v4h1"/>',
};

const PALETTE = {
  success: { accent: '#059669', soft: '#d1fae5', ring: 'rgba(5,150,105,.16)' },
  error: { accent: '#dc2626', soft: '#fee2e2', ring: 'rgba(220,38,38,.16)' },
  warning: { accent: '#d97706', soft: '#fef3c7', ring: 'rgba(217,119,6,.16)' },
  info: { accent: '#0f3d5c', soft: '#dbeafe', ring: 'rgba(15,61,92,.16)' },
};

/**
 * Render a full standalone result page.
 * `message` is escaped; `extraHtml` is trusted and must never contain
 * user input.
 */
function renderPage({
  variant = 'success',
  title,
  heading,
  message,
  actionUrl,
  actionLabel,
  extraHtml = '',
}) {
  const p = PALETTE[variant] || PALETTE.info;
  const icon = ICONS[variant] || ICONS.info;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} — ${escapeHtml(APP_NAME)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Tajawal:wght@400;500;700&display=swap" rel="stylesheet">
<style>
  *,*::before,*::after{box-sizing:border-box}
  body{
    margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
    font-family:'Tajawal','Segoe UI',Tahoma,Arial,sans-serif;
    background:linear-gradient(160deg,#0f3d5c 0%,#0b2a40 55%,#081c2b 100%);
    color:#101828;-webkit-font-smoothing:antialiased;
  }
  .card{
    width:100%;max-width:470px;background:#fff;border-radius:18px;
    padding:40px 32px 30px;text-align:center;
    box-shadow:0 18px 50px rgba(8,28,43,.35);
    animation:rise .45s cubic-bezier(.2,.8,.2,1) both;
  }
  @keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
  .badge{
    width:76px;height:76px;margin:0 auto 22px;border-radius:50%;
    display:grid;place-items:center;background:${p.soft};color:${p.accent};
    box-shadow:0 0 0 10px ${p.ring};
  }
  .badge svg{width:36px;height:36px;fill:none;stroke:currentColor;stroke-width:2.4;stroke-linecap:round;stroke-linejoin:round}
  h1{margin:0 0 12px;font-size:23px;font-weight:700;line-height:1.5}
  p.msg{margin:0 0 26px;font-size:15.5px;line-height:2;color:#475467}
  .btn{
    display:inline-block;padding:13px 38px;border:0;border-radius:10px;
    background:${p.accent};color:#fff;font-family:inherit;font-size:16px;
    font-weight:700;text-decoration:none;cursor:pointer;
    transition:transform .15s ease,filter .15s ease;
  }
  .btn:hover{filter:brightness(1.08);transform:translateY(-1px)}
  .brand{margin-top:26px;padding-top:18px;border-top:1px solid #eaecf0;font-size:12.5px;color:#98a2b3}
  @media (prefers-color-scheme:dark){
    .card{background:#121a22}
    h1{color:#f2f4f7}
    p.msg{color:#98a2b3}
    .brand{border-color:#1f2a36}
  }
</style>
</head>
<body>
<main class="card" role="main">
  <div class="badge"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg></div>
  <h1>${escapeHtml(heading)}</h1>
  <p class="msg">${escapeHtml(message)}</p>
  ${actionUrl ? `<a class="btn" href="${escapeHtml(actionUrl)}">${escapeHtml(actionLabel || 'متابعة')}</a>` : ''}
  ${extraHtml}
  <div class="brand">${escapeHtml(APP_NAME)}</div>
</main>
</body>
</html>`;
}

const pages = {
  verified: (name) =>
    renderPage({
      variant: 'success',
      title: 'تم تأكيد البريد',
      heading: 'تم تأكيد بريدك الإلكتروني بنجاح',
      message: name
        ? `مرحباً ${name}، أصبح حسابك مُنشَّطاً الآن. يمكنك تسجيل الدخول والبدء في استخدام المنصة.`
        : 'أصبح حسابك مُنشَّطاً الآن. يمكنك تسجيل الدخول والبدء في استخدام المنصة.',
      actionUrl: LOGIN_URL,
      actionLabel: 'تسجيل الدخول',
    }),

  alreadyVerified: () =>
    renderPage({
      variant: 'warning',
      title: 'الحساب مُنشَّط مسبقاً',
      heading: 'هذا الحساب مُنشَّط بالفعل',
      message:
        'تم تأكيد بريدك الإلكتروني سابقاً، ولا حاجة لاستخدام الرابط مرة أخرى. يمكنك تسجيل الدخول مباشرة.',
      actionUrl: LOGIN_URL,
      actionLabel: 'تسجيل الدخول',
    }),

  missingToken: () =>
    renderPage({
      variant: 'error',
      title: 'رابط غير مكتمل',
      heading: 'رابط التأكيد غير مكتمل',
      message:
        'لم نجد رمز التحقق في الرابط. تأكد من فتح الرابط كاملاً كما ورد في رسالة البريد الإلكتروني، أو اطلب رابطاً جديداً.',
      actionUrl: LOGIN_URL,
      actionLabel: 'العودة لصفحة الدخول',
    }),

  invalidToken: () =>
    renderPage({
      variant: 'error',
      title: 'رابط غير صالح',
      heading: 'رابط التأكيد غير صالح',
      message:
        'هذا الرابط غير صحيح أو تم استخدامه من قبل. إذا لم تتمكن من تأكيد بريدك بعد، اطلب رابط تنشيط جديداً من صفحة تسجيل الدخول.',
      actionUrl: LOGIN_URL,
      actionLabel: 'العودة لصفحة الدخول',
    }),

  expiredToken: () =>
    renderPage({
      variant: 'warning',
      title: 'انتهت صلاحية الرابط',
      heading: 'انتهت صلاحية رابط التأكيد',
      message:
        'مضى وقت طويل على إرسال هذا الرابط ولم يعد صالحاً. يمكنك طلب رابط تنشيط جديد وسنرسله إلى بريدك الإلكتروني.',
      actionUrl: LOGIN_URL,
      actionLabel: 'طلب رابط جديد',
    }),

  suspended: () =>
    renderPage({
      variant: 'error',
      title: 'الحساب موقوف',
      heading: 'هذا الحساب موقوف',
      message:
        'تم إيقاف حسابك من قبل إدارة المنصة. الرجاء التواصل مع الدعم الفني لمزيد من التفاصيل.',
    }),

  serverError: () =>
    renderPage({
      variant: 'error',
      title: 'خطأ غير متوقع',
      heading: 'حدث خطأ غير متوقع',
      message:
        'لم نتمكن من إكمال العملية في الوقت الحالي. الرجاء المحاولة مرة أخرى بعد قليل، وإذا استمرت المشكلة تواصل مع الدعم الفني.',
    }),

  notFound: () =>
    renderPage({
      variant: 'info',
      title: 'الصفحة غير موجودة',
      heading: 'الصفحة غير موجودة',
      message: 'الرابط الذي فتحته غير صحيح أو تم نقل الصفحة إلى مكان آخر.',
      actionUrl: '/',
      actionLabel: 'الصفحة الرئيسية',
    }),
};

module.exports = { renderPage, pages, escapeHtml };
