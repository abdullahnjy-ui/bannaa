#!/usr/bin/env node
// Entry point: node src/index.js
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');

const root = path.resolve(__dirname, '..');
const cfgFile = process.env.BANNAA_MODELS || path.join(root, 'config', 'models.json');
if (!fs.existsSync(cfgFile)) {
  console.error(`Model config not found: ${cfgFile}\nCopy config/models.example.json to config/models.json and edit it.`);
  process.exit(1);
}
const models = JSON.parse(fs.readFileSync(cfgFile, 'utf8')).models;
const port = +(process.env.PORT || 8080);
const host = process.env.HOST || '0.0.0.0';
const adminToken = process.env.ADMIN_TOKEN || '';
if (!process.env.ADMIN_EMAIL) console.warn('NOTE: ADMIN_EMAIL/ADMIN_PASSWORD are not set. Set them to create the first administrator account.');

const app = createApp({
  models,
  dataDir: process.env.BANNAA_DATA || path.join(root, 'data'),
  webDir: process.env.BANNAA_WEB || path.resolve(root, '..', 'web'),
  adminToken,
});
app.ready.then(() => app.server.listen(port, host, () => {
  console.log(`Bannaa server on http://${host}:${port}  (Control Center: /control)`);
  for (const m of app.manager.snapshot()) console.log(`  model ${m.id} [${m.type}/${m.kind}] ${m.model || ''} ${m.baseUrl || ''}`);
}));
const stop = () => { console.log('shutting down'); app.close().then(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
