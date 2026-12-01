// Input guard for build requests (security layer of the engines spec).
// - the user's description is limited to 5000 characters;
// - descriptions that ask for shell/system/database-destroying commands or try to read
//   server secrets are refused before any model is called (no credit is spent on them).
'use strict';

const MAX_DESCRIPTION = 5000;
const BLOCKED = [
  { re: /\brm\s+-(?:[a-z]*r[a-z]*f|[a-z]*f[a-z]*r)[a-z]*\b/i, label: 'rm -rf' },
  { re: /\bsudo\b/i, label: 'sudo' },
  { re: /\bdrop\s+table\b/i, label: 'DROP TABLE' },
  { re: /\bos\s*\.\s*environ\b/i, label: 'os.environ' },
  { re: /\bprocess\s*\.\s*env\b/i, label: 'process.env' },
  { re: /\/etc\/passwd\b/i, label: '/etc/passwd' },
];

class GuardError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.status = 400; Object.assign(this, extra); }
}

/** Check one user description. Throws GuardError; returns the trimmed text when it is safe. */
function checkDescription(text, { lang = 'ar', max = MAX_DESCRIPTION } = {}) {
  const s = String(text == null ? '' : text);
  // Look through zero-width characters and odd spacing people use to slip past filters.
  const flat = s.normalize('NFKC').replace(/[​-‏⁠﻿­]/g, '');
  if (flat.length > max) {
    throw new GuardError('too_long', lang === 'en' ? `The description is longer than ${max} characters (${flat.length}). Shorten it and try again.` : `وصف الطلب أطول من ${max} حرف (${flat.length}). اختصره وحاول مرة أخرى.`, { limit: max, length: flat.length });
  }
  const hit = BLOCKED.find((b) => b.re.test(flat));
  if (hit) {
    throw new GuardError('blocked_input', lang === 'en' ? `The request contains a blocked instruction (${hit.label}). Bannaa does not build apps that run system commands, delete databases or read server secrets.` : `الطلب يحتوي على تعليمة محظورة (${hit.label}). لا يبني بنّاء تطبيقات تنفّذ أوامر النظام أو تحذف قواعد البيانات أو تقرأ أسرار الخادم.`, { matched: hit.label });
  }
  return s.trim();
}

/** Strict published-app id: letters and digits only (Python's str.isalnum on ASCII), 1..64 chars. */
const isAppId = (id) => typeof id === 'string' && /^[A-Za-z0-9]{1,64}$/.test(id);

module.exports = { checkDescription, GuardError, isAppId, MAX_DESCRIPTION, BLOCKED };
