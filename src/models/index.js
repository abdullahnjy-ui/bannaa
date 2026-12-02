// src/models/index.js
// نقطة استيراد واحدة:  const { User, Plan } = require('../models');
//
// ملاحظة: نموذج التطبيقات (Apps) ليس هنا — هو نموذجك الحالي في منصتك،
// ويُربط بنظام الاشتراكات عبر src/domain/usage.js لا عبر هذا الملف.

module.exports = {
  User: require('./User'),
  Plan: require('./Plan'),
  Subscription: require('./Subscription'),
  Notification: require('./Notification'),
  AuditLog: require('./AuditLog'),
};
