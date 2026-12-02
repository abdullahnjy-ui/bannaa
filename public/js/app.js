/* ===========================================================================
   منصة البناء الذكي — طبقة الواجهة المشتركة
   API wrapper, auth state, toasts, formatters, nav rendering.
   =========================================================================== */

(function () {
  'use strict';

  const TOKEN_KEY = 'scp_token';
  const USER_KEY = 'scp_user';

  // ----------------------------------------------------------------- store --

  const store = {
    get token() {
      try {
        return localStorage.getItem(TOKEN_KEY);
      } catch {
        return null;
      }
    },
    set token(value) {
      try {
        if (value) localStorage.setItem(TOKEN_KEY, value);
        else localStorage.removeItem(TOKEN_KEY);
      } catch {
        /* private browsing — the httpOnly cookie still carries the session */
      }
    },
    get user() {
      try {
        return JSON.parse(localStorage.getItem(USER_KEY) || 'null');
      } catch {
        return null;
      }
    },
    set user(value) {
      try {
        if (value) localStorage.setItem(USER_KEY, JSON.stringify(value));
        else localStorage.removeItem(USER_KEY);
      } catch {
        /* ignore */
      }
    },
    clear() {
      this.token = null;
      this.user = null;
    },
  };

  // ---------------------------------------------------------------- toasts --

  function ensureToastHost() {
    let host = document.getElementById('toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toasts';
      document.body.appendChild(host);
    }
    return host;
  }

  function toast(message, kind = 'info', ms = 4800) {
    if (!message) return;
    const host = ensureToastHost();
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = message;
    host.appendChild(el);
    setTimeout(() => {
      el.style.opacity = '0';
      el.style.transition = 'opacity .3s';
      setTimeout(() => el.remove(), 320);
    }, ms);
  }

  // ------------------------------------------------------------------- api --

  class ApiError extends Error {
    constructor(body, status) {
      super(body?.message || 'حدث خطأ غير متوقع.');
      this.code = body?.code || 'UNKNOWN';
      this.status = status;
      this.fields = body?.fields || null;
      this.body = body;
    }
  }

  async function request(path, { method = 'GET', body, query, silent = false } = {}) {
    let url = path.startsWith('/') ? path : `/${path}`;

    if (query) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== '') {
          params.set(key, value);
        }
      }
      const qs = params.toString();
      if (qs) url += `?${qs}`;
    }

    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (store.token) headers.Authorization = `Bearer ${store.token}`;

    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        credentials: 'same-origin',
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      const err = new ApiError(
        { message: 'تعذّر الاتصال بالخادم. الرجاء التحقق من اتصالك بالإنترنت.', code: 'NETWORK' },
        0
      );
      if (!silent) toast(err.message, 'error');
      throw err;
    }

    let payload = null;
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      payload = await response.json().catch(() => null);
    }

    if (!response.ok) {
      const err = new ApiError(payload, response.status);

      // Session problems: clear and bounce to login (except on the login page).
      const sessionCodes = ['NO_TOKEN', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'PASSWORD_CHANGED', 'USER_NOT_FOUND'];
      if (response.status === 401 && sessionCodes.includes(err.code)) {
        store.clear();
        if (!/login\.html|index\.html|\/$/.test(location.pathname)) {
          toast('انتهت الجلسة. الرجاء تسجيل الدخول مرة أخرى.', 'warn');
          setTimeout(() => {
            location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`;
          }, 900);
        }
        throw err;
      }

      if (!silent) toast(err.message, 'error', 6000);
      throw err;
    }

    return payload;
  }

  const api = {
    get: (path, query, opts) => request(path, { ...opts, query }),
    post: (path, body, opts) => request(path, { ...opts, method: 'POST', body }),
    patch: (path, body, opts) => request(path, { ...opts, method: 'PATCH', body }),
    del: (path, opts) => request(path, { ...opts, method: 'DELETE' }),
  };

  // ------------------------------------------------------------ formatters --

  function formatSAR(amount, { withSymbol = true, decimals = 2 } = {}) {
    const n = Number(amount);
    const safe = Number.isFinite(n) ? n : 0;
    const negative = safe < 0;
    const fixed = Math.abs(safe).toFixed(decimals);
    const [whole, frac] = fixed.split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    const body = frac ? `${grouped}.${frac}` : grouped;
    const signed = negative ? `-${body}` : body;
    return withSymbol ? `${signed} ر.س` : signed;
  }

  function formatNumber(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString('en-US') : '0';
  }

  const AR_MONTHS = [
    'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
    'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
  ];

  function formatDate(value, { withTime = false } = {}) {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '—';
    const base = `${d.getDate()} ${AR_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
    if (!withTime) return base;
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return `${base} — ${hh}:${mm}`;
  }

  function relativeTime(value) {
    if (!value) return '—';
    const diff = Date.now() - new Date(value).getTime();
    const mins = Math.round(diff / 60000);
    if (Number.isNaN(mins)) return '—';
    if (mins < 1) return 'الآن';
    if (mins < 60) return `قبل ${mins} دقيقة`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `قبل ${hours} ساعة`;
    const days = Math.round(hours / 24);
    if (days < 30) return `قبل ${days} يوم`;
    return formatDate(value);
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // --------------------------------------------------------- Arabic labels --

  const LABELS = {
    role: {
      client: 'مالك مشروع', contractor: 'مقاول', engineer: 'مهندس استشاري',
      supplier: 'مورّد', admin: 'مشرف',
    },
    projectStatus: {
      draft: 'مسودة', planning: 'قيد التخطيط', tendering: 'في مرحلة المناقصة',
      in_progress: 'قيد التنفيذ', on_hold: 'متوقف مؤقتاً', completed: 'مكتمل', cancelled: 'ملغي',
    },
    projectType: {
      residential: 'سكني', commercial: 'تجاري', industrial: 'صناعي',
      infrastructure: 'بنية تحتية', renovation: 'ترميم وتجديد',
    },
    tenderStatus: {
      draft: 'مسودة', open: 'مفتوحة', closed: 'مغلقة',
      awarded: 'تم الترسية', cancelled: 'ملغاة',
    },
    bidStatus: {
      submitted: 'مُقدَّم', shortlisted: 'قائمة مختصرة', awarded: 'تمت الترسية',
      rejected: 'مرفوض', withdrawn: 'مسحوب',
    },
    taskStatus: {
      todo: 'لم تبدأ', in_progress: 'قيد التنفيذ', review: 'قيد المراجعة',
      done: 'منجزة', blocked: 'معطّلة',
    },
    phaseStatus: {
      not_started: 'لم تبدأ', in_progress: 'قيد التنفيذ',
      completed: 'مكتملة', on_hold: 'متوقفة',
    },
    priority: { low: 'منخفضة', medium: 'متوسطة', high: 'عالية', urgent: 'عاجلة' },
    subscriptionStatus: {
      pending: 'بانتظار التفعيل', active: 'نشط', expired: 'منتهي',
      cancelled: 'ملغي', rejected: 'مرفوض',
    },
    poStatus: {
      draft: 'مسودة', sent: 'مُرسل', confirmed: 'مؤكد',
      partially_received: 'مستلم جزئياً', received: 'مستلم', cancelled: 'ملغي',
    },
    health: {
      on_track: 'يسير حسب الخطة', at_risk: 'معرّض للتأخير',
      delayed: 'متأخر', completed: 'مكتمل', not_started: 'لم يبدأ',
    },
    unit: {
      m: 'متر طول', m2: 'متر مربع', m3: 'متر مكعب', ton: 'طن', kg: 'كجم',
      bag: 'كيس', pcs: 'عدد', ls: 'مقطوعية', hour: 'ساعة', day: 'يوم', truck: 'نقلة',
    },
    materialCategory: {
      concrete: 'خرسانة', steel: 'حديد تسليح', blocks: 'بلوك', cement: 'أسمنت',
      aggregate: 'ركام ورمل', finishes: 'تشطيبات', electrical: 'كهرباء',
      plumbing: 'سباكة', hvac: 'تكييف', doors_windows: 'أبواب ونوافذ',
      insulation: 'عزل', other: 'أخرى',
    },
  };

  function label(group, value) {
    return LABELS[group]?.[value] || value || '—';
  }

  // Badge colour per status value.
  const BADGE_TONE = {
    completed: 'green', active: 'green', awarded: 'green', done: 'green',
    received: 'green', confirmed: 'green', on_track: 'green',
    in_progress: 'navy', open: 'navy', submitted: 'navy',
    planning: 'navy', tendering: 'navy', sent: 'navy', review: 'navy',
    shortlisted: 'amber', pending: 'amber', on_hold: 'amber', at_risk: 'amber',
    partially_received: 'amber', draft: '', not_started: '', todo: '',
    cancelled: 'red', rejected: 'red', expired: 'red', blocked: 'red',
    delayed: 'red', withdrawn: 'red', closed: '',
  };

  function badge(group, value) {
    const tone = BADGE_TONE[value] ?? '';
    return `<span class="badge ${tone}">${escapeHtml(label(group, value))}</span>`;
  }

  function progressBar(percent, { health } = {}) {
    const pct = Math.max(0, Math.min(100, Number(percent) || 0));
    let tone = '';
    if (health === 'delayed') tone = 'bad';
    else if (health === 'completed' || pct >= 100) tone = 'good';
    return `<div class="progress-cell">
      <div class="bar ${tone}"><span style="width:${pct}%"></span></div>
      <span class="pct num">${pct}%</span>
    </div>`;
  }

  // ------------------------------------------------------------------ auth --

  /** Redirects to login when there is no session. Returns the user or null. */
  async function requireSession({ adminOnly = false } = {}) {
    if (!store.token && !document.cookie.includes('token=')) {
      location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`;
      return null;
    }

    try {
      const res = await api.get('/api/auth/me', null, { silent: true });
      const data = res.data;
      store.user = data.user;

      if (adminOnly && data.user.role !== 'admin') {
        toast('هذه الصفحة متاحة للمشرفين فقط.', 'error');
        setTimeout(() => { location.href = '/dashboard.html'; }, 1200);
        return null;
      }

      window.SCP.session = data;
      return data;
    } catch (err) {
      store.clear();
      location.href = `/login.html?next=${encodeURIComponent(location.pathname + location.search)}`;
      return null;
    }
  }

  async function logout() {
    try {
      await api.post('/api/auth/logout', {}, { silent: true });
    } catch {
      /* logging out locally matters more than the server round-trip */
    }
    store.clear();
    location.href = '/login.html';
  }

  // ------------------------------------------------------------------- nav --

  const NAV_ITEMS = [
    { href: '/dashboard.html', label: 'لوحة التحكم', icon: '▦', roles: '*' },
    { group: 'المشاريع' },
    { href: '/projects.html', label: 'المشاريع', icon: '🏗', roles: '*' },
    { href: '/tenders.html', label: 'المناقصات', icon: '📋', roles: '*' },
    { href: '/bids.html', label: 'عروضي', icon: '💼', roles: ['contractor'] },
    { group: 'المواد والتوريد' },
    { href: '/materials.html', label: 'المواد والأسعار', icon: '🧱', roles: '*' },
    { href: '/suppliers.html', label: 'الموردون', icon: '🚚', roles: '*' },
    { href: '/purchase-orders.html', label: 'أوامر الشراء', icon: '🧾', roles: '*' },
    { group: 'الحساب' },
    { href: '/subscription.html', label: 'الاشتراك', icon: '⭐', roles: '*' },
    { href: '/profile.html', label: 'الملف الشخصي', icon: '👤', roles: '*' },
    { href: '/admin.html', label: 'إدارة المنصة', icon: '⚙', roles: ['admin'] },
  ];

  function renderShell({ active, user, title, subtitle, actions = '' }) {
    const initials = (user?.name || '؟').trim().charAt(0);

    const navHtml = NAV_ITEMS.map((item) => {
      if (item.group) return `<div class="group-label">${escapeHtml(item.group)}</div>`;
      if (item.roles !== '*' && !item.roles.includes(user?.role)) return '';
      const isActive = active === item.href ? ' active' : '';
      return `<a class="nav-link${isActive}" href="${item.href}">
        <span aria-hidden="true">${item.icon}</span><span>${escapeHtml(item.label)}</span>
      </a>`;
    }).join('');

    return `
      <aside class="sidebar">
        <div class="brand"><span aria-hidden="true">🏗️</span><span>البناء الذكي</span></div>
        <nav>${navHtml}</nav>
      </aside>
      <div class="main">
        <header class="topbar">
          <div class="who">
            <div class="avatar">${escapeHtml(initials)}</div>
            <div>
              <div class="bold small">${escapeHtml(user?.name || '')}</div>
              <div class="tiny faint">${escapeHtml(label('role', user?.role))}</div>
            </div>
          </div>
          <div class="flex">
            <a class="btn ghost sm" href="/notifications.html" id="notif-link">الإشعارات</a>
            <button class="btn ghost sm" id="logout-btn" type="button">خروج</button>
          </div>
        </header>
        <div class="content">
          <div class="page-head">
            <div>
              <h1 class="mb-0">${escapeHtml(title || '')}</h1>
              ${subtitle ? `<p class="sub">${escapeHtml(subtitle)}</p>` : ''}
            </div>
            <div class="btn-row">${actions}</div>
          </div>
          <div id="page-body"></div>
        </div>
      </div>`;
  }

  /** Builds the shell, wires logout, and shows the unread badge. */
  async function mountShell(options) {
    const root = document.getElementById('app') || document.body;
    root.className = 'app';
    root.innerHTML = renderShell(options);

    document.getElementById('logout-btn')?.addEventListener('click', logout);

    // Subscription warning banner (grace period / expiring soon).
    const access = window.SCP.session?.subscription;
    if (access?.warning) {
      const body = document.getElementById('page-body');
      const banner = document.createElement('div');
      banner.className = 'alert warn';
      banner.innerHTML = `${escapeHtml(access.warning)}
        <a href="/subscription.html" class="bold">إدارة الاشتراك</a>`;
      body.before(banner);
    }

    try {
      const res = await api.get('/api/notifications/unread-count', null, { silent: true });
      const count = res?.data?.unreadCount || 0;
      if (count > 0) {
        const link = document.getElementById('notif-link');
        if (link) link.textContent = `الإشعارات (${count})`;
      }
    } catch {
      /* a failing badge must not break the page */
    }

    return document.getElementById('page-body');
  }

  // ----------------------------------------------------------------- forms --

  /** Reads a form into a plain object, dropping empty strings. */
  function readForm(form) {
    const data = {};
    for (const el of form.elements) {
      if (!el.name || el.disabled) continue;
      if (el.type === 'checkbox') {
        data[el.name] = el.checked;
      } else if (el.type === 'number') {
        if (el.value !== '') data[el.name] = Number(el.value);
      } else if (el.value !== '') {
        data[el.name] = el.value;
      }
    }
    return data;
  }

  /** Paints server-side field errors onto the matching inputs. */
  function showFieldErrors(form, fields) {
    form.querySelectorAll('.field.invalid').forEach((f) => f.classList.remove('invalid'));
    if (!fields) return;
    for (const [name, message] of Object.entries(fields)) {
      const input = form.elements[name];
      const wrapper = input?.closest('.field');
      if (!wrapper) continue;
      wrapper.classList.add('invalid');
      let err = wrapper.querySelector('.err');
      if (!err) {
        err = document.createElement('div');
        err.className = 'err';
        wrapper.appendChild(err);
      }
      err.textContent = message;
    }
  }

  /** Wraps a submit handler with button state + error painting. */
  function onSubmit(form, handler) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const button = form.querySelector('[type="submit"]');
      const original = button?.innerHTML;
      if (button) {
        button.disabled = true;
        button.innerHTML = '<span class="spinner"></span> جارٍ المعالجة...';
      }
      try {
        await handler(readForm(form), form);
      } catch (err) {
        if (err.fields) showFieldErrors(form, err.fields);
      } finally {
        if (button) {
          button.disabled = false;
          button.innerHTML = original;
        }
      }
    });
  }

  // ----------------------------------------------------------------- modal --

  function modal({ title, bodyHtml, onOpen }) {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop open';
    backdrop.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true">
        <div class="modal-head">
          <h2>${escapeHtml(title)}</h2>
          <button class="modal-close" type="button" aria-label="إغلاق">&times;</button>
        </div>
        <div class="modal-body">${bodyHtml}</div>
      </div>`;

    const close = () => backdrop.remove();
    backdrop.querySelector('.modal-close').addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    document.addEventListener('keydown', function esc(e) {
      if (e.key === 'Escape') {
        close();
        document.removeEventListener('keydown', esc);
      }
    });

    document.body.appendChild(backdrop);
    onOpen?.(backdrop.querySelector('.modal-body'), close);
    return { close, root: backdrop };
  }

  function confirmDialog(message, { danger = false, confirmLabel = 'تأكيد' } = {}) {
    return new Promise((resolve) => {
      const { close } = modal({
        title: 'تأكيد الإجراء',
        bodyHtml: `
          <p>${escapeHtml(message)}</p>
          <div class="btn-row mt-2">
            <button class="btn ${danger ? 'red' : ''}" id="cd-yes" type="button">${escapeHtml(confirmLabel)}</button>
            <button class="btn ghost" id="cd-no" type="button">إلغاء</button>
          </div>`,
        onOpen: (body) => {
          body.querySelector('#cd-yes').addEventListener('click', () => {
            close();
            resolve(true);
          });
          body.querySelector('#cd-no').addEventListener('click', () => {
            close();
            resolve(false);
          });
        },
      });
    });
  }

  // ------------------------------------------------------------- utilities --

  function qs(name) {
    return new URLSearchParams(location.search).get(name);
  }

  function emptyState(message, { icon = '📭', actionHtml = '' } = {}) {
    return `<div class="empty">
      <div class="icon" aria-hidden="true">${icon}</div>
      <p>${escapeHtml(message)}</p>
      ${actionHtml}
    </div>`;
  }

  function renderPager(meta, onPage) {
    if (!meta || meta.pages <= 1) return '';
    const id = `pager-${Math.random().toString(36).slice(2, 8)}`;
    setTimeout(() => {
      const host = document.getElementById(id);
      if (!host) return;
      host.querySelector('[data-prev]')?.addEventListener('click', () => onPage(meta.page - 1));
      host.querySelector('[data-next]')?.addEventListener('click', () => onPage(meta.page + 1));
    }, 0);
    return `<div class="pager" id="${id}">
      <button class="btn ghost sm" data-prev ${meta.hasPrev ? '' : 'disabled'}>السابق</button>
      <span class="small muted">صفحة <span class="num">${meta.page}</span> من <span class="num">${meta.pages}</span>
        (<span class="num">${meta.total}</span> نتيجة)</span>
      <button class="btn ghost sm" data-next ${meta.hasNext ? '' : 'disabled'}>التالي</button>
    </div>`;
  }

  function loadingRows(cols = 4, rows = 4) {
    let html = '';
    for (let r = 0; r < rows; r += 1) {
      html += '<tr>';
      for (let c = 0; c < cols; c += 1) html += '<td><div class="skeleton"></div></td>';
      html += '</tr>';
    }
    return html;
  }

  // ---------------------------------------------------------------- export --

  window.SCP = {
    store, api, ApiError, toast,
    formatSAR, formatNumber, formatDate, relativeTime, escapeHtml,
    LABELS, label, badge, progressBar,
    requireSession, logout, mountShell,
    readForm, showFieldErrors, onSubmit,
    modal, confirmDialog,
    qs, emptyState, renderPager, loadingRows,
    session: null,
  };
})();
