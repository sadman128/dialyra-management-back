'use strict';

/**
 * Migration 003: AI Agent Call Mode, Instructions, Voices & Result Metadata
 * Reversible (up & down) and idempotent across MySQL 5.7 / 8.0+ & MariaDB.
 *
 * Keeps all existing `flow_id` columns UNSIGNED untouched.
 * NULL or 'flow' in `call_mode` always behaves as a standard IVR flow call.
 */

async function hasColumn(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [tableName, columnName]
  );
  return rows.length > 0;
}

async function addCallModeColumn(conn, tableName) {
  if (!(await hasColumn(conn, tableName, 'call_mode'))) {
    await conn.query(
      `ALTER TABLE \`${tableName}\` ADD COLUMN \`call_mode\` ENUM('flow','ai_agent') COLLATE utf8mb4_unicode_ci DEFAULT 'flow'`
    );
  }
}

async function dropColumnIfExists(conn, tableName, columnName) {
  if (await hasColumn(conn, tableName, columnName)) {
    await conn.query(`ALTER TABLE \`${tableName}\` DROP COLUMN \`${columnName}\``);
  }
}

async function up(conn) {
  await addCallModeColumn(conn, 'business_settings');
  await addCallModeColumn(conn, 'product_flow_list');
  await addCallModeColumn(conn, 'orders');
  await addCallModeColumn(conn, 'call_queue');
  await addCallModeColumn(conn, 'call_history');

  if (!(await hasColumn(conn, 'business_settings', 'ai_call_instruction'))) {
    await conn.query('ALTER TABLE `business_settings` ADD COLUMN `ai_call_instruction` LONGTEXT COLLATE utf8mb4_unicode_ci DEFAULT NULL');
  }
  if (!(await hasColumn(conn, 'business_settings', 'ai_call_voice'))) {
    await conn.query("ALTER TABLE `business_settings` ADD COLUMN `ai_call_voice` VARCHAR(50) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'Aoede'");
  }
  if (!(await hasColumn(conn, 'business_settings', 'ai_call_max_duration_sec'))) {
    await conn.query('ALTER TABLE `business_settings` ADD COLUMN `ai_call_max_duration_sec` INT NOT NULL DEFAULT 120');
  }

  for (const table of ['orders', 'call_history']) {
    if (!(await hasColumn(conn, table, 'ai_summary'))) {
      await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`ai_summary\` TEXT COLLATE utf8mb4_unicode_ci DEFAULT NULL`);
    }
    if (!(await hasColumn(conn, table, 'ai_requests'))) {
      await conn.query(`ALTER TABLE \`${table}\` ADD COLUMN \`ai_requests\` JSON DEFAULT NULL`);
    }
  }
}

async function down(conn) {
  for (const table of ['orders', 'call_history']) {
    await dropColumnIfExists(conn, table, 'ai_requests');
    await dropColumnIfExists(conn, table, 'ai_summary');
  }
  await dropColumnIfExists(conn, 'business_settings', 'ai_call_max_duration_sec');
  await dropColumnIfExists(conn, 'business_settings', 'ai_call_voice');
  await dropColumnIfExists(conn, 'business_settings', 'ai_call_instruction');
  for (const table of ['call_history', 'call_queue', 'orders', 'product_flow_list', 'business_settings']) {
    await dropColumnIfExists(conn, table, 'call_mode');
  }
}

module.exports = { id: '003_ai_agent_calls', up, down };
