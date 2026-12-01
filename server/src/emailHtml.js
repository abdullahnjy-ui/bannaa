// A designed email (RTL, the platform's colours, one big button) with the same words as the text version.
// Inline styles and tables only, so it shows the same in Gmail, Outlook and phone mail apps.
'use strict';
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function buttonEmail({ greeting, lines = [], button, link, validity = '', ignore = '' }) {
  const p = (t, st = '') => `<p style="margin:0 0 14px;font-size:16px;line-height:1.8;color:#1f2a3d;${st}">${esc(t)}</p>`;
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#eef2f8">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef2f8;padding:28px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:520px;background:#ffffff;border-radius:14px;overflow:hidden;font-family:Tahoma,'Segoe UI',Arial,sans-serif" dir="rtl">
<tr><td style="background:#0d1626;padding:20px 28px;text-align:right">
<span style="font-size:22px;font-weight:bold;color:#38bdf8">بنّاء</span>
<span style="font-size:13px;color:#8a9bb5;margin-right:8px">منصة البناء الذكية</span></td></tr>
<tr><td style="padding:28px 28px 8px;text-align:right">
${p(greeting, 'font-weight:bold;font-size:18px')}
${lines.map((l) => p(l)).join('')}
<table role="presentation" cellspacing="0" cellpadding="0" style="margin:8px 0 18px"><tr><td style="border-radius:10px;background:#0ea5e9">
<a href="${esc(link)}" target="_blank" style="display:inline-block;padding:14px 30px;font-size:17px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:10px">${esc(button)}</a>
</td></tr></table>
${validity ? p(validity, 'font-size:14px;color:#5d6f8b') : ''}
<p style="margin:0 0 6px;font-size:13px;color:#5d6f8b">إن لم يعمل الزر، انسخ هذا الرابط في المتصفح:</p>
<p style="margin:0 0 18px;font-size:12px;color:#0ea5e9;word-break:break-all;direction:ltr;text-align:left">${esc(link)}</p>
</td></tr>
<tr><td style="padding:14px 28px 22px;border-top:1px solid #e3e8f0;text-align:right">
<p style="margin:0;font-size:12px;line-height:1.7;color:#8a9bb5">${esc(ignore)}</p></td></tr>
</table></td></tr></table></body></html>`;
}

module.exports = { buttonEmail, esc };
