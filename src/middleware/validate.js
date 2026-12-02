// src/middleware/validate.js
// Thin Express wrappers around the tested validation engine in domain/schema.
//
// On success the sanitized, whitelisted result REPLACES req.body / req.query
// / req.params, so handlers downstream can only see fields the rules allow.

const ApiError = require('../utils/ApiError');
const { validateObject } = require('../domain/schema');

function makeValidator(source) {
  return function validate(rules, options = {}) {
    return function validateMiddleware(req, _res, next) {
      const result = validateObject(req[source], rules, options);

      if (!result.valid) {
        const firstMessage = Object.values(result.errors)[0];
        return next(
          ApiError.badRequest(firstMessage, 'VALIDATION_ERROR', { fields: result.errors })
        );
      }

      // Express 5 makes req.query a getter; assign defensively.
      try {
        req[source] = result.data;
      } catch {
        Object.defineProperty(req, source, {
          value: result.data,
          writable: true,
          configurable: true,
        });
      }

      return next();
    };
  };
}

const validateBody = makeValidator('body');
const validateQuery = makeValidator('query');
const validateParams = makeValidator('params');

/** PATCH helper: same rules, `required` ignored. */
function validateBodyPartial(rules, options = {}) {
  return validateBody(rules, { ...options, partial: true });
}

/** Reusable rule for a route like /api/projects/:id */
const idParamRules = {
  id: { type: 'objectId', required: true, labelAr: 'المُعرّف' },
};

module.exports = {
  validateBody,
  validateBodyPartial,
  validateQuery,
  validateParams,
  idParamRules,
};
