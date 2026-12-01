#!/usr/bin/env node
// Entry point of the app-host container: node src/appHostMain.js
'use strict';
const path = require('node:path');
const { createAppHost } = require('./appHost');

const sitesDir = process.env.SITES_DIR || path.join(process.env.BANNAA_DATA || path.join(__dirname, '..', 'data'), 'sites');
const host = createAppHost({ sitesDir, perIpPerMinute: +(process.env.APP_RATE_PER_MIN || 300) });
const port = +(process.env.APP_HOST_PORT || 8090), iport = +(process.env.APP_HOST_INTERNAL_PORT || 8091);
host.server.listen(port, '0.0.0.0', () => console.log(`Bannaa app host on :${port} (sites: ${sitesDir})`));
host.internal.listen(iport, process.env.APP_HOST_INTERNAL_BIND || '0.0.0.0', () => console.log(`internal (ask/stats/health) on :${iport}`));
const stop = () => { host.server.close(); host.internal.close(() => process.exit(0)); };
process.on('SIGTERM', stop); process.on('SIGINT', stop);
