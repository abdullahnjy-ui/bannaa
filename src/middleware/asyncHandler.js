// src/middleware/asyncHandler.js
// Express 4 does not catch rejected promises from async handlers — an
// unhandled rejection leaves the request hanging forever. Wrapping every
// async route in this forwards errors to the error handler instead.
//
// Usage:  router.get('/x', asyncHandler(async (req, res) => { ... }))

function asyncHandler(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

module.exports = asyncHandler;
