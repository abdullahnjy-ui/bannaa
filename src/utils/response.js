// src/utils/response.js
// Every endpoint answers with the same envelope, so the frontend
// can rely on one shape: { success, code, message, data, meta }

/**
 * @param {import('express').Response} res
 * @param {object} opts
 */
function ok(res, { status = 200, code = 'OK', message = '', data = null, meta } = {}) {
  const body = { success: true, code };
  if (message) body.message = message;
  if (data !== null && data !== undefined) body.data = data;
  if (meta) body.meta = meta;
  return res.status(status).json(body);
}

function created(res, opts = {}) {
  return ok(res, { status: 201, code: 'CREATED', ...opts });
}

/**
 * Paginated list response.
 * @param {object} opts
 * @param {Array}  opts.items
 * @param {number} opts.total
 * @param {number} opts.page
 * @param {number} opts.limit
 */
function paginated(res, { items, total, page, limit, code = 'OK', message = '' }) {
  return ok(res, {
    code,
    message,
    data: items,
    meta: {
      total,
      page,
      limit,
      pages: limit > 0 ? Math.ceil(total / limit) : 0,
      hasNext: page * limit < total,
      hasPrev: page > 1,
    },
  });
}

/**
 * Parse and clamp pagination query params.
 * Guards against page=0, negative values, and absurd limits.
 */
function parsePagination(query = {}, { defaultLimit = 20, maxLimit = 100 } = {}) {
  let page = Number.parseInt(query.page, 10);
  let limit = Number.parseInt(query.limit, 10);

  if (!Number.isFinite(page) || page < 1) page = 1;
  if (!Number.isFinite(limit) || limit < 1) limit = defaultLimit;
  if (limit > maxLimit) limit = maxLimit;

  return { page, limit, skip: (page - 1) * limit };
}

/**
 * Whitelist-based sort parser. Prevents sorting by arbitrary fields.
 * @param {string} raw      e.g. "-createdAt" or "nameAr"
 * @param {string[]} allowed
 */
function parseSort(raw, allowed, fallback = '-createdAt') {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const field = raw.replace(/^-/, '');
  if (!allowed.includes(field)) return fallback;
  return raw.startsWith('-') ? `-${field}` : field;
}

module.exports = { ok, created, paginated, parsePagination, parseSort };
