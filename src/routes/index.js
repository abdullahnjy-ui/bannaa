// src/routes/index.js
const express = require('express');

const { ok } = require('../utils/response');
const { generalLimiter } = require('../middleware/rateLimit');
const { optionalAuth } = require('../middleware/auth');

const { authRouter, pagesRouter } = require('./auth.routes');
const subscriptionRouter = require('./subscription.routes');
const notificationRouter = require('./notification.routes');
const adminRouter = require('./admin.routes');

const api = express.Router();

api.use(generalLimiter);

// بعض النقاط تتصرف بشكل مختلف عند تسجيل الدخول (مثل عرض الباقات)
// بدون أن تتطلبه.
api.use(optionalAuth);

api.get('/', (_req, res) =>
  ok(res, {
    message: 'واجهة الحسابات والاشتراكات — منصة بنّاء',
    data: {
      version: '1.0.0',
      endpoints: ['/api/auth', '/api/subscriptions', '/api/notifications', '/api/admin'],
    },
  })
);

api.use('/auth', authRouter);
api.use('/subscriptions', subscriptionRouter);
api.use('/notifications', notificationRouter);
api.use('/admin', adminRouter);

module.exports = { api, pagesRouter };
