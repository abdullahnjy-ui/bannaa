// src/utils/ApiError.js
// One error type for the whole app, carrying an HTTP status, a machine-readable
// code for the frontend to branch on, and an Arabic message for the user.

class ApiError extends Error {
  /**
   * @param {number} status  HTTP status code
   * @param {string} code    machine-readable code, e.g. 'EMAIL_NOT_VERIFIED'
   * @param {string} message Arabic message shown to the user
   * @param {object} [meta]  extra fields merged into the JSON response
   */
  constructor(status, code, message, meta = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.meta = meta;
    this.isOperational = true; // expected error, not a bug
    Error.captureStackTrace(this, this.constructor);
  }

  // ----- Shorthand constructors (Arabic defaults) -----

  static badRequest(message = 'البيانات المُرسلة غير صحيحة.', code = 'BAD_REQUEST', meta) {
    return new ApiError(400, code, message, meta);
  }

  static unauthorized(message = 'الرجاء تسجيل الدخول للمتابعة.', code = 'UNAUTHORIZED', meta) {
    return new ApiError(401, code, message, meta);
  }

  static forbidden(message = 'ليس لديك صلاحية للقيام بهذا الإجراء.', code = 'FORBIDDEN', meta) {
    return new ApiError(403, code, message, meta);
  }

  static notFound(message = 'العنصر المطلوب غير موجود.', code = 'NOT_FOUND', meta) {
    return new ApiError(404, code, message, meta);
  }

  static conflict(message = 'هذا العنصر موجود بالفعل.', code = 'CONFLICT', meta) {
    return new ApiError(409, code, message, meta);
  }

  static gone(message = 'انتهت صلاحية هذا الرابط.', code = 'GONE', meta) {
    return new ApiError(410, code, message, meta);
  }

  static tooMany(message = 'عدد المحاولات كبير. الرجاء المحاولة بعد قليل.', code = 'TOO_MANY_REQUESTS', meta) {
    return new ApiError(429, code, message, meta);
  }

  static internal(message = 'حدث خطأ غير متوقع في الخادم.', code = 'SERVER_ERROR', meta) {
    const err = new ApiError(500, code, message, meta);
    err.isOperational = false;
    return err;
  }
}

module.exports = ApiError;
