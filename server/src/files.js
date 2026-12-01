// Multi-file view of a Bannaa app (the "Code Live" project shape: index.html + styles.css + app.js).
// Bannaa stores and publishes one self-contained HTML file; these two functions convert
// between that file and the three-file project, losslessly for what Bannaa generates.
'use strict';

const LINK = '<link rel="stylesheet" href="styles.css">';
const SCRIPT = '<script src="app.js"></script>';

/** One HTML file -> { 'index.html', 'styles.css', 'app.js' }. */
function splitHtml(html) {
  let h = String(html || '');
  const css = [], js = [];
  let firstStyle = true;
  h = h.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (m, body) => { css.push(body.trim()); if (firstStyle) { firstStyle = false; return LINK; } return ''; });
  const scripts = [];
  h.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (m, attrs, body, off) => { if (!/\bsrc\s*=/.test(attrs) && !/type\s*=\s*["']?(application\/(ld\+)?json|text\/template)/i.test(attrs)) scripts.push({ m, body }); return m; });
  if (scripts.length) {
    const last = scripts[scripts.length - 1].m;
    for (const s of scripts) { js.push(s.body.trim()); if (s.m !== last) h = h.replace(s.m, ''); }
    h = h.replace(last, SCRIPT);
  }
  return { 'index.html': h, 'styles.css': css.join('\n\n'), 'app.js': js.join('\n;\n') };
}

/** { 'index.html', 'styles.css', 'app.js', ... } -> one self-contained HTML file. */
function combineFiles(files) {
  let h = String(files['index.html'] || '');
  const css = files['styles.css'] || '', js = files['app.js'] || '';
  const styleTag = css ? `<style>\n${css}\n</style>` : '';
  const scriptTag = js ? `<script>\n${js.replace(/<\/script/gi, '<\\/script')}\n</script>` : '';
  const linkRe = /<link\b[^>]*href=["']\.?\/?styles\.css["'][^>]*>/i, scriptRe = /<script\b[^>]*src=["']\.?\/?app\.js["'][^>]*>\s*<\/script>/i;
  if (linkRe.test(h)) h = h.replace(linkRe, () => styleTag);
  else if (styleTag) h = /<\/head>/i.test(h) ? h.replace(/<\/head>/i, () => `${styleTag}\n</head>`) : styleTag + h;
  if (scriptRe.test(h)) h = h.replace(scriptRe, () => scriptTag);
  else if (scriptTag) h = /<\/body>/i.test(h) ? h.replace(/<\/body>(?![\s\S]*<\/body>)/i, () => `${scriptTag}\n</body>`) : h + scriptTag;
  return h;
}

const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,80}(\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,80}){0,4}$/;
/** Validate a files object from a client or a worker. Returns a clean copy or throws. */
function cleanFiles(files, { maxFiles = 30, maxBytes = 3e6 } = {}) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw Object.assign(new Error('ملفات المشروع غير صالحة.'), { status: 400, code: 'bad_files' });
  const out = {}; let total = 0;
  for (const [name, content] of Object.entries(files)) {
    if (!NAME_RE.test(name) || name.includes('..')) throw Object.assign(new Error(`اسم ملف غير مسموح: ${String(name).slice(0, 60)}`), { status: 400, code: 'bad_files' });
    if (typeof content !== 'string') throw Object.assign(new Error(`محتوى الملف ${name} ليس نصاً.`), { status: 400, code: 'bad_files' });
    total += Buffer.byteLength(content);
    out[name] = content;
  }
  if (Object.keys(out).length > maxFiles) throw Object.assign(new Error(`الحد الأقصى ${maxFiles} ملفاً.`), { status: 400, code: 'bad_files' });
  if (total > maxBytes) throw Object.assign(new Error('حجم الملفات يتجاوز 3 MB.'), { status: 413, code: 'too_large' });
  return out;
}

module.exports = { splitHtml, combineFiles, cleanFiles };
