// src/routes/notification.routes.js
const express = require('express');

const ApiError = require('../utils/ApiError');
const { ok, paginated, parsePagination } = require('../utils/response');
const asyncHandler = require('../middleware/asyncHandler');
const { requireAuth } = require('../middleware/auth');
const { validateQuery, validateParams, idParamRules } = require('../middleware/validate');
const { Notification } = require('../models');

const router = express.Router();
router.use(requireAuth);

router.get(
  '/',
  validateQuery({
    page: { type: 'integer', min: 1 },
    limit: { type: 'integer', min: 1, max: 50 },
    unreadOnly: { type: 'boolean' },
  }),
  asyncHandler(async (req, res) => {
    const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 50 });

    const filter = { user: req.user._id };
    if (req.query.unreadOnly === true) filter.isRead = false;

    const [items, total, unreadCount] = await Promise.all([
      Notification.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Notification.countDocuments(filter),
      Notification.countDocuments({ user: req.user._id, isRead: false }),
    ]);

    return ok(res, {
      data: items,
      meta: {
        total,
        page,
        limit,
        pages: Math.ceil(total / limit),
        unreadCount,
      },
    });
  })
);

router.get(
  '/unread-count',
  asyncHandler(async (req, res) => {
    const unreadCount = await Notification.countDocuments({
      user: req.user._id,
      isRead: false,
    });
    return ok(res, { data: { unreadCount } });
  })
);

router.post(
  '/:id/read',
  validateParams(idParamRules),
  asyncHandler(async (req, res) => {
    const notification = await Notification.findOne({
      _id: req.params.id,
      user: req.user._id,
    });
    if (!notification) {
      throw ApiError.notFound('الإشعار غير موجود.', 'NOTIFICATION_NOT_FOUND');
    }

    notification.isRead = true;
    await notification.save();

    return ok(res, { code: 'MARKED_READ', message: 'تم تحديد الإشعار كمقروء.' });
  })
);

router.post(
  '/read-all',
  asyncHandler(async (req, res) => {
    const result = await Notification.updateMany(
      { user: req.user._id, isRead: false },
      { $set: { isRead: true, readAt: new Date() } }
    );

    return ok(res, {
      code: 'ALL_MARKED_READ',
      message: `تم تحديد ${result.modifiedCount} إشعاراً كمقروء.`,
      data: { count: result.modifiedCount },
    });
  })
);

module.exports = router;
