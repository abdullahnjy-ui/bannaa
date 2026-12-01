#!/usr/bin/env node
// Restore a full platform backup into a NEW, empty data directory (never over live data):
//   node src/restorePlatform.js <data>/platform-backups/<name> /path/to/new-data
// Then start the server with BANNAA_DATA=/path/to/new-data (and the app host with the same folder).
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const [src, dest] = process.argv.slice(2);
if (!src || !dest) { console.error('usage: node src/restorePlatform.js <backup-folder> <new-empty-data-folder>'); process.exit(2); }
const manifest = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));
if (manifest.format !== 'bannaa-platform-backup/1') { console.error('not a Bannaa platform backup'); process.exit(2); }
if (fs.existsSync(dest) && fs.readdirSync(dest).length) { console.error(`refusing: ${dest} is not empty`); process.exit(3); }
fs.mkdirSync(dest, { recursive: true });
for (const f of fs.readdirSync(src)) if (f !== 'manifest.json') fs.cpSync(path.join(src, f), path.join(dest, f), { recursive: true });
fs.mkdirSync(path.join(dest, 'logs'), { recursive: true });
console.log(`restored backup of ${manifest.at} (${manifest.users} users, ${manifest.sites} sites) into ${dest}`);
