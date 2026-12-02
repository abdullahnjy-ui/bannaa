// src/routes/index.js
// Mounts every router. Order matters where paths overlap — see the note on
// the execution router below.

const express = require('express');

const { ok } = require('../utils/response');
const { generalLimiter } = require('../middleware/rateLimit');
const { optionalAuth } = require('../middleware/auth');

const { authRouter, pagesRouter } = require('./auth.routes');
const subscriptionRouter = require('./subscription.routes');
const projectRouter = require('./project.routes');
const { tenderRouter, bidRouter } = require('./tender.routes');
const executionRouter = require('./execution.routes');
const { materialRouter, supplierRouter, poRouter } = require('./material.routes');
const notificationRouter = require('./notification.routes');
const adminRouter = require('./admin.routes');

const api = express.Router();

api.use(generalLimiter);

// A few endpoints behave differently when signed in (e.g. plan visibility),
// without requiring it.
api.use(optionalAuth);

api.get('/', (_req, res) =>
  ok(res, {
    message: 'واجهة برمجة منصة البناء الذكي',
    data: {
      version: '1.0.0',
      endpoints: [
        '/api/auth',
        '/api/subscriptions',
        '/api/projects',
        '/api/tenders',
        '/api/bids',
        '/api/materials',
        '/api/suppliers',
        '/api/purchase-orders',
        '/api/notifications',
        '/api/admin',
      ],
    },
  })
);

api.use('/auth', authRouter);
api.use('/subscriptions', subscriptionRouter);
api.use('/projects', projectRouter);
api.use('/tenders', tenderRouter);
api.use('/bids', bidRouter);
api.use('/materials', materialRouter);
api.use('/suppliers', supplierRouter);
api.use('/purchase-orders', poRouter);
api.use('/notifications', notificationRouter);
api.use('/admin', adminRouter);

// The execution router owns /projects/:projectId/phases, /tasks/:id and
// /reports/:id. It is mounted last at the API root: when projectRouter has no
// matching route it calls next(), and the request falls through to here.
api.use('/', executionRouter);

module.exports = { api, pagesRouter };
