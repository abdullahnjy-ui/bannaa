#!/usr/bin/env node
// Entry point: node src/index.js
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');

const root = path.resolve(__dirname, '..');
const cfgFile = process.env.BANNAA_MODELS || path.join(root, 'config', 'models.json');
const enginesFile = process.env.BANNAA_ENGINES || path.join(root, 'config', 'models_config.yaml');
const { Engines } = require('./engines');
// Engines (models_config.yaml) are enough to start: models.json is optional when they exist.
let engines = null;
if (fs.existsSync(enginesFile)) {
  try { engines = Engines.load(enginesFile); } catch (e) { console.error(`Engine config error (${enginesFile}): ${e.message}`); process.exit(1); }
}
if (!fs.existsSync(cfgFile) && !engines) {
  console.error(`Model config not found: ${cfgFile}\nCopy config/models.example.json to config/models.json, or keep config/models_config.yaml.`);
  process.exit(1);
}
const models = fs.existsSync(cfgFile) ? JSON.parse(fs.readFileSync(cfgFile, 'utf8')).models : [];
if (engines) {
  const missing = [...new Set(engines.models().map((m) => m.apiKeyEnv))].filter((k) => k && !process.env[k]);
  if (missing.length) console.warn(`NOTE: engine keys not set: ${missing.join(', ')} (engines fall back to the other providers/models).`);
}
const port = +(process.env.PORT || 8080);
const host = process.env.HOST || '0.0.0.0';
// Server key for scripts and automation (never in a web page). FORGE_API_KEY is the same key under the name used by render.yaml.
const adminToken = process.env.ADMIN_TOKEN || process.env.FORGE_API_KEY || '';
if (!process.env.ADMIN_EMAIL) console.warn('NOTE: ADMIN_EMAIL/ADMIN_PASSWORD are not set. Set them to create the first administrator account.');

// Inline app host (single small server / development): the publish center checks apps through it.
if (process.env.APP_HOST_INLINE === '1') {
  process.env.APP_HOST_URL ||= `http://127.0.0.1:${process.env.APP_HOST_PORT || 8090}`;
  process.env.APP_HOST_INTERNAL_URL ||= `http://127.0.0.1:${process.env.APP_HOST_INTERNAL_PORT || 8091}`;
}
// Path mode (one port, e.g. Render): live checks reach this same process.
if (process.env.APPS_PATH_MODE === '1') process.env.APP_SELF_URL ||= `http://127.0.0.1:${port}`;
const app = createApp({
  models, engines, plansSeed: null, // starting plans from config/plans_seed.json (once)
  dataDir: process.env.BANNAA_DATA || path.join(root, 'data'),
  webDir: process.env.BANNAA_WEB || path.resolve(root, '..', 'web'),
  adminToken,
  // AI Core on by default; internal models tried before external ones on a new install.
  intelligence: { coreEnabled: process.env.AI_CORE !== '0', preferInternal: process.env.PREFER_INTERNAL !== '0' },
});
app.ready.then(() => app.server.listen(port, host, () => {
  console.log(`Bannaa server on http://${host}:${port}  (Control Center: /control)`);
  for (const m of app.manager.snapshot()) console.log(`  model ${m.id} [${m.type}/${m.kind}] ${m.model || ''} ${m.baseUrl || ''}`);
}));
// Optional: serve published apps from this same process (development / single small server).
if (process.env.APP_HOST_INLINE === '1') {
  const { createAppHost } = require('./appHost');
  const h = createAppHost({ sitesDir: app.store.p('sites') });
  h.server.listen(+(process.env.APP_HOST_PORT || 8090), host, () => console.log(`app host on :${process.env.APP_HOST_PORT || 8090}`));
  h.internal.listen(+(process.env.APP_HOST_INTERNAL_PORT || 8091), '127.0.0.1');
}
// Automatic full platform backup (default every 24 h; BACKUP_EVERY_HOURS=0 turns it off).
const every = +(process.env.BACKUP_EVERY_HOURS ?? 24);
if (every > 0) setInterval(() => { try { const b = app.cloud.platformBackup({ keep: +(process.env.BACKUP_KEEP || 7) }); console.log(`platform backup ${b.name} (${b.bytes} bytes)`); } catch (e) { console.error('platform backup failed:', e.message); } }, every * 3600000).unref();
const stop = () => { console.log('shutting down'); app.close().then(() => process.exit(0)); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
