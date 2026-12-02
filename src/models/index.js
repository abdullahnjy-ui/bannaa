// src/models/index.js
// Single import point:  const { User, Project } = require('../models');

module.exports = {
  User: require('./User'),
  Plan: require('./Plan'),
  Subscription: require('./Subscription'),
  Project: require('./Project'),
  ContractorProfile: require('./ContractorProfile'),
  Tender: require('./Tender'),
  Bid: require('./Bid'),
  Phase: require('./Phase'),
  Task: require('./Task'),
  ProgressReport: require('./ProgressReport'),
  Material: require('./Material'),
  Supplier: require('./Supplier'),
  PurchaseOrder: require('./PurchaseOrder'),
  Notification: require('./Notification'),
  AuditLog: require('./AuditLog'),
};
