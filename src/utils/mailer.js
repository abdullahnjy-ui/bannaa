// src/utils/mailer.js
// All outbound email, via Resend over HTTPS (Render blocks SMTP ports).
//
// Every send* function resolves to { ok, id, error } and never throws, so a
// mail outage degrades the feature instead of failing the request.

const { Resend } = require('resend');
const config = require('../config/env');

let resendClient = null;
function getResend() {
  if (!config.mail.apiKey) return null;
  if (!resendClient) resendClient = new Resend(config.mail.apiKey);
  return resendClient;
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------------------------------------------------------------------------
// Shared RTL email shell (table-based for Outlook/Gmail compatibility)
// ---------------------------------------------------------------------------

function shell({ preheader = '', headingAr, bodyHtml, ctaUrl, ctaLabel, footerNote = '' }) {
  const app = escapeHtml(config.app.nameAr);
  const support = config.mail.supportEmail;

  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(headingAr)}</title></head>
<body style="margin:0;padding:0;background-color:#f4f6f8;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f4f6f8;padding:32px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background-color:#ffffff;border-radius:14px;overflow:hidden;box-shadow:0 2px 10px rgba(16,24,40,.07);font-family:'Segoe UI',Tahoma,Arial,sans-serif;">

  <tr><td style="background-color:#0f3d5c;padding:26px 32px;text-align:right;">
    <div style="color:#fff;font-size:20px;font-weight:700;">${app}</div>
    <div style="color:#9fc4dc;font-size:13px;margin-top:5px;">${escapeHtml(headingAr)}</div>
  </td></tr>

  <tr><td style="padding:30px 32px;text-align:right;direction:rtl;">
    ${bodyHtml}
    ${
      ctaUrl
        ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 20px;">
             <tr><td align="center" bgcolor="#f59e0b" style="border-radius:8px;">
               <a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:14px 34px;font-size:16px;font-weight:700;color:#1a1a1a;text-decoration:none;border-radius:8px;">${escapeHtml(ctaLabel || 'متابعة')}</a>
             </td></tr>
           </table>
           <p style="margin:0 0 6px;font-size:13px;color:#667085;">إذا لم يعمل الزر، انسخ الرابط التالي:</p>
           <p style="margin:0;font-size:12px;word-break:break-all;"><a href="${escapeHtml(ctaUrl)}" style="color:#0f3d5c;">${escapeHtml(ctaUrl)}</a></p>`
        : ''
    }
    ${footerNote ? `<p style="margin:22px 0 0;font-size:13px;color:#98a2b3;line-height:1.8;">${escapeHtml(footerNote)}</p>` : ''}
  </td></tr>

  <tr><td style="background-color:#f9fafb;padding:16px 32px;text-align:right;border-top:1px solid #eaecf0;">
    <div style="font-size:12px;color:#98a2b3;">© ${new Date().getFullYear()} ${app}${support ? ` — للدعم: ${escapeHtml(support)}` : ''}</div>
  </td></tr>

</table>
</td></tr></table>
</body></html>`;
}

// ---------------------------------------------------------------------------
// Core send
// ---------------------------------------------------------------------------

async function send({ to, subject, html, text }) {
  if (!config.mail.enabled) {
    console.log(`[mailer] MAIL_ENABLED=false — would have emailed ${to}: ${subject}`);
    return { ok: true, id: 'disabled', error: null };
  }

  const resend = getResend();
  if (!resend) {
    const msg = 'RESEND_API_KEY is not set — email not sent.';
    console.error('[mailer]', msg);
    return { ok: false, id: null, error: msg };
  }

  try {
    // The SDK returns { data, error } rather than throwing on API errors.
    const { data, error } = await resend.emails.send({
      from: config.mail.from,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      text,
    });

    if (error) {
      console.error('[mailer] Resend error:', error);
      return { ok: false, id: null, error: error.message || 'Resend API error' };
    }

    console.log(`[mailer] sent "${subject}" to ${to} (${data?.id})`);
    return { ok: true, id: data?.id || null, error: null };
  } catch (err) {
    // Network-level failure only.
    console.error('[mailer] network failure:', err.message);
    return { ok: false, id: null, error: err.message };
  }
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

async function sendVerificationEmail({ to, name, verifyUrl, ttlHours = 24 }) {
  const html = shell({
    preheader: 'خطوة واحدة متبقية لتنشيط حسابك',
    headingAr: 'تأكيد البريد الإلكتروني',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || 'عميلنا العزيز')}،</p>
      <p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">
        شكراً لتسجيلك في <strong>${escapeHtml(config.app.nameAr)}</strong>.
        لم يتبقَّ سوى خطوة واحدة لتنشيط حسابك: اضغط على الزر التالي لتأكيد بريدك الإلكتروني.
      </p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-right:3px solid #f59e0b;background-color:#fffbf2;border-radius:6px;">
        <tr><td style="padding:13px 16px;font-size:13px;color:#7a5a12;line-height:1.8;">
          هذا الرابط صالح لمدة <strong>${ttlHours} ساعة</strong> فقط، ويُستخدم مرة واحدة.
        </td></tr>
      </table>`,
    ctaUrl: verifyUrl,
    ctaLabel: 'تأكيد البريد الإلكتروني',
    footerNote: 'إذا لم تقم بإنشاء هذا الحساب، يمكنك تجاهل هذه الرسالة بأمان ولن يتم تنشيط أي حساب.',
  });

  const text = [
    `مرحباً ${name || ''},`,
    '',
    `لتأكيد بريدك الإلكتروني في ${config.app.nameAr}، افتح الرابط التالي:`,
    verifyUrl,
    '',
    `الرابط صالح لمدة ${ttlHours} ساعة ويُستخدم مرة واحدة.`,
  ].join('\n');

  return send({
    to,
    subject: `تأكيد بريدك الإلكتروني — ${config.app.nameAr}`,
    html,
    text,
  });
}

async function sendPasswordResetEmail({ to, name, resetUrl, ttlMinutes = 60 }) {
  const html = shell({
    preheader: 'رابط إعادة تعيين كلمة المرور',
    headingAr: 'إعادة تعيين كلمة المرور',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || '')}،</p>
      <p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">
        وصلنا طلب لإعادة تعيين كلمة المرور لحسابك. اضغط الزر التالي لاختيار كلمة مرور جديدة.
        الرابط صالح لمدة <strong>${ttlMinutes} دقيقة</strong>.
      </p>`,
    ctaUrl: resetUrl,
    ctaLabel: 'إعادة تعيين كلمة المرور',
    footerNote:
      'إذا لم تطلب ذلك، تجاهل هذه الرسالة — كلمة مرورك الحالية ستبقى كما هي. ننصح بتغييرها إذا تكرر وصول هذه الرسائل.',
  });

  return send({
    to,
    subject: `إعادة تعيين كلمة المرور — ${config.app.nameAr}`,
    html,
    text: `لإعادة تعيين كلمة المرور افتح الرابط (صالح ${ttlMinutes} دقيقة):\n${resetUrl}`,
  });
}

async function sendSubscriptionActivatedEmail({ to, name, planNameAr, endsAt, dashboardUrl }) {
  const endsText = endsAt
    ? `اشتراكك صالح حتى <strong>${new Date(endsAt).toISOString().slice(0, 10)}</strong>.`
    : 'اشتراكك مفتوح المدة بدون تاريخ انتهاء.';

  const html = shell({
    preheader: 'تم تفعيل اشتراكك',
    headingAr: 'تم تفعيل اشتراكك',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || '')}،</p>
      <p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">
        تم تفعيل اشتراكك في خطة <strong>${escapeHtml(planNameAr || '')}</strong> بنجاح.
        ${endsText}
      </p>`,
    ctaUrl: dashboardUrl,
    ctaLabel: 'الانتقال إلى لوحة التحكم',
  });

  return send({
    to,
    subject: `تم تفعيل اشتراكك — ${config.app.nameAr}`,
    html,
    text: `تم تفعيل اشتراكك في خطة ${planNameAr}.`,
  });
}

async function sendSubscriptionRejectedEmail({ to, name, reasonAr }) {
  const html = shell({
    preheader: 'بخصوص طلب اشتراكك',
    headingAr: 'طلب الاشتراك',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || '')}،</p>
      <p style="margin:0 0 12px;font-size:15px;line-height:1.9;color:#475467;">
        نعتذر، لم نتمكن من تفعيل طلب اشتراكك في الوقت الحالي.
      </p>
      ${reasonAr ? `<p style="margin:0;font-size:15px;line-height:1.9;color:#475467;"><strong>السبب:</strong> ${escapeHtml(reasonAr)}</p>` : ''}`,
    footerNote: 'يمكنك تقديم طلب جديد أو التواصل مع الدعم الفني لمساعدتك.',
  });

  return send({ to, subject: `بخصوص طلب اشتراكك — ${config.app.nameAr}`, html, text: reasonAr || '' });
}

async function sendTenderInvitationEmail({ to, name, tenderTitleAr, deadline, tenderUrl }) {
  const html = shell({
    preheader: 'دعوة للمشاركة في مناقصة',
    headingAr: 'دعوة لتقديم عرض سعر',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || '')}،</p>
      <p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">
        تمت دعوتك لتقديم عرض سعر على مناقصة <strong>${escapeHtml(tenderTitleAr || '')}</strong>.
        ${deadline ? `الموعد النهائي لتقديم العروض: <strong>${new Date(deadline).toISOString().slice(0, 10)}</strong>.` : ''}
      </p>`,
    ctaUrl: tenderUrl,
    ctaLabel: 'عرض تفاصيل المناقصة',
  });

  return send({
    to,
    subject: `دعوة لتقديم عرض: ${tenderTitleAr} — ${config.app.nameAr}`,
    html,
    text: `تمت دعوتك لتقديم عرض على مناقصة ${tenderTitleAr}. التفاصيل: ${tenderUrl}`,
  });
}

async function sendBidAwardedEmail({ to, name, tenderTitleAr, amountSAR, tenderUrl }) {
  const html = shell({
    preheader: 'تمت ترسية المناقصة عليك',
    headingAr: 'مبروك — تمت الترسية',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || '')}،</p>
      <p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">
        يسرّنا إبلاغك بترسية مناقصة <strong>${escapeHtml(tenderTitleAr || '')}</strong> على عرضكم
        بقيمة <strong>${escapeHtml(String(amountSAR || ''))} ر.س</strong>.
      </p>`,
    ctaUrl: tenderUrl,
    ctaLabel: 'عرض تفاصيل الترسية',
  });

  return send({
    to,
    subject: `تمت ترسية المناقصة عليكم — ${config.app.nameAr}`,
    html,
    text: `تمت ترسية مناقصة ${tenderTitleAr} على عرضكم بقيمة ${amountSAR} ر.س.`,
  });
}

async function sendSubscriptionExpiringEmail({ to, name, planNameAr, daysRemaining, renewUrl }) {
  const html = shell({
    preheader: `اشتراكك ينتهي بعد ${daysRemaining} يوم`,
    headingAr: 'تنبيه انتهاء الاشتراك',
    bodyHtml: `
      <p style="margin:0 0 14px;font-size:17px;color:#101828;font-weight:600;">مرحباً ${escapeHtml(name || '')}،</p>
      <p style="margin:0;font-size:15px;line-height:1.9;color:#475467;">
        اشتراكك في خطة <strong>${escapeHtml(planNameAr || '')}</strong> سينتهي بعد
        <strong>${escapeHtml(String(daysRemaining))} يوم</strong>.
        لتفادي انقطاع الخدمة، الرجاء التجديد قبل انتهاء المدة.
      </p>`,
    ctaUrl: renewUrl,
    ctaLabel: 'تجديد الاشتراك',
  });

  return send({
    to,
    subject: `اشتراكك ينتهي قريباً — ${config.app.nameAr}`,
    html,
    text: `اشتراكك ينتهي بعد ${daysRemaining} يوم. للتجديد: ${renewUrl}`,
  });
}

module.exports = {
  send,
  shell,
  sendVerificationEmail,
  sendPasswordResetEmail,
  sendSubscriptionActivatedEmail,
  sendSubscriptionRejectedEmail,
  sendSubscriptionExpiringEmail,
  sendTenderInvitationEmail,
  sendBidAwardedEmail,
};
