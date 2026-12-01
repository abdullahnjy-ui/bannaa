// Database helpers shared by the modules that own tables.
'use strict';

/**
 * Every table that belongs to a subscriber names its owner column `user_id` (the platform's isolation rule).
 * Databases created before that rule used `owner_id`: rename it in place, keeping every row and index.
 * Runs before each module's CREATE TABLE IF NOT EXISTS, so new and old databases end up identical.
 */
function ownerColumnToUserId(db, tables) {
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    if (cols.includes('owner_id') && !cols.includes('user_id')) db.exec(`ALTER TABLE ${t} RENAME COLUMN owner_id TO user_id`);
  }
}

module.exports = { ownerColumnToUserId };
