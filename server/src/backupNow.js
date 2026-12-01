#!/usr/bin/env node
// Make a full, consistent platform backup now (used by deploy/update.sh before every update).
//   node src/backupNow.js            -> prints the backup folder name
'use strict';
const path = require('node:path');
const { Store } = require('./store');
const { Auth } = require('./auth');
const { Cloud } = require('./cloud');
const dataDir = process.env.BANNAA_DATA || path.join(__dirname, '..', 'data');
const store = new Store(dataDir);
const auth = new Auth(dataDir);
const cloud = new Cloud({ store, auth });
const b = cloud.platformBackup({ keep: +(process.env.BACKUP_KEEP || 7) });
auth.log('platform_backup', { detail: { by: 'backupNow', name: b.name } });
console.log(JSON.stringify(b));
auth.db.close();
