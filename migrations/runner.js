'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

function loadMigrations() {
  return fs.readdirSync(__dirname)
    .filter((f) => /^\d+_.+\.js$/.test(f))
    .sort()
    .map((f) => require(path.join(__dirname, f)));
}

async function ensureMigrationsTable(conn) {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS \`schema_migrations\` (
      \`id\` varchar(128) NOT NULL,
      \`applied_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
}

async function runMigrations(direction = 'up', connOverride = null) {
  const migrations = loadMigrations();
  const ownConn = !connOverride;
  const conn = connOverride || await mysql.createConnection({
    host: process.env.DB_HOST || '127.0.0.1',
    port: parseInt(process.env.DB_PORT, 10) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'dialyra_management'
  });

  try {
    await ensureMigrationsTable(conn);
    const [appliedRows] = await conn.query('SELECT id FROM `schema_migrations` ORDER BY id ASC');
    const applied = new Set(appliedRows.map((r) => r.id));

    if (direction === 'up') {
      const executed = [];
      for (const m of migrations) {
        if (applied.has(m.id)) continue;
        await m.up(conn);
        await conn.query('INSERT INTO `schema_migrations` (id) VALUES (?)', [m.id]);
        executed.push(m.id);
      }
      return { direction: 'up', executed };
    }

    if (direction === 'down') {
      const reverted = [];
      for (const m of [...migrations].reverse()) {
        if (!applied.has(m.id)) continue;
        await m.down(conn);
        await conn.query('DELETE FROM `schema_migrations` WHERE id = ?', [m.id]);
        reverted.push(m.id);
        break; // Revert one step at a time cleanly
      }
      return { direction: 'down', reverted };
    }

    return { direction: 'status', applied: Array.from(applied), available: migrations.map((m) => m.id) };
  } finally {
    if (ownConn) await conn.end();
  }
}

if (require.main === module) {
  const dir = process.argv[2] || 'up';
  runMigrations(dir)
    .then((res) => {
      console.log('[MIGRATIONS]', JSON.stringify(res));
      process.exit(0);
    })
    .catch((err) => {
      console.error('[MIGRATION_FAILED]', err.message);
      process.exit(1);
    });
}

module.exports = { runMigrations, loadMigrations };
