'use strict';

/**
 * Migration 001: Sync Runtime Schema Columns, Enums, Unique Constraints, and Concurrency Table
 * Reversible (up & down) and idempotent across MySQL 5.7 / 8.0+.
 */

async function hasColumn(conn, tableName, columnName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1`,
    [tableName, columnName]
  );
  return rows.length > 0;
}

async function hasIndex(conn, tableName, indexName) {
  const [rows] = await conn.query(
    `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1`,
    [tableName, indexName]
  );
  return rows.length > 0;
}

async function up(conn) {
  // 1. business_settings extensions
  if (!(await hasColumn(conn, 'business_settings', 'platform'))) {
    await conn.query("ALTER TABLE `business_settings` ADD COLUMN `platform` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT 'woocommerce' AFTER `domain`");
  }
  if (!(await hasColumn(conn, 'business_settings', 'platform_version'))) {
    await conn.query("ALTER TABLE `business_settings` ADD COLUMN `platform_version` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT '11.3.1' AFTER `platform`");
  }
  if (!(await hasColumn(conn, 'business_settings', 'inbound_call_enabled'))) {
    await conn.query("ALTER TABLE `business_settings` ADD COLUMN `inbound_call_enabled` tinyint(1) NOT NULL DEFAULT 0 AFTER `call_enabled`");
  }
  if (!(await hasColumn(conn, 'business_settings', 'call_delay_mins'))) {
    await conn.query("ALTER TABLE `business_settings` ADD COLUMN `call_delay_mins` int(10) unsigned NOT NULL DEFAULT 0 AFTER `retry_delay_mins`");
  }

  // 2. orders `'dnc'` and `'no_auto_call'` enum support
  await conn.query(
    "ALTER TABLE `orders` MODIFY COLUMN `call_status` enum('pending','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed','dnc','no_auto_call','deleted') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending'",
    "ALTER TABLE `business_settings` ADD COLUMN IF NOT EXISTS `dialyra_token` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL"
  );

  // 3. call_queue runtime semaphore columns
  if (!(await hasColumn(conn, 'call_queue', 'call_id'))) {
    await conn.query("ALTER TABLE `call_queue` ADD COLUMN `call_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `flow_id`");
  }
  if (!(await hasColumn(conn, 'call_queue', 'db_time'))) {
    await conn.query("ALTER TABLE `call_queue` ADD COLUMN `db_time` datetime DEFAULT NULL AFTER `call_id`");
  }

  // 4. call_history session idempotency unique index
  if (!(await hasIndex(conn, 'call_history', 'uq_call_session_id'))) {
    await conn.query("ALTER TABLE `call_history` ADD UNIQUE KEY `uq_call_session_id` (`call_session_id`)");
  }

  // 5. engine_capacity table + seed row
  await conn.query(`
    CREATE TABLE IF NOT EXISTS \`engine_capacity\` (
      \`id\` tinyint(3) unsigned NOT NULL,
      \`max_concurrent_calls\` int(10) unsigned NOT NULL DEFAULT 20,
      \`available_calls\` int(10) unsigned NOT NULL DEFAULT 20,
      \`last_synced_at\` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await conn.query(`
    INSERT INTO \`engine_capacity\` (\`id\`, \`max_concurrent_calls\`, \`available_calls\`)
    VALUES (1, 20, 20)
    ON DUPLICATE KEY UPDATE \`id\` = \`id\`;
  `);
}

async function down(conn) {
  await conn.query('DROP TABLE IF EXISTS `engine_capacity`');

  if (await hasIndex(conn, 'call_history', 'uq_call_session_id')) {
    await conn.query('ALTER TABLE `call_history` DROP INDEX `uq_call_session_id`');
  }
  if (await hasColumn(conn, 'call_queue', 'db_time')) {
    await conn.query('ALTER TABLE `call_queue` DROP COLUMN `db_time`');
  }
  if (await hasColumn(conn, 'call_queue', 'call_id')) {
    await conn.query('ALTER TABLE `call_queue` DROP COLUMN `call_id`');
  }

  // Coerce any 'dnc' and 'no_auto_call' rows back before reverting enum safely
  await conn.query("UPDATE `orders` SET `call_status` = 'pending' WHERE `call_status` IN ('dnc', 'no_auto_call')");
  await conn.query(
    "ALTER TABLE `orders` MODIFY COLUMN `call_status` enum('pending','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending'"
  );

  if (await hasColumn(conn, 'business_settings', 'call_delay_mins')) {
    await conn.query('ALTER TABLE `business_settings` DROP COLUMN `call_delay_mins`');
  }
  if (await hasColumn(conn, 'business_settings', 'inbound_call_enabled')) {
    await conn.query('ALTER TABLE `business_settings` DROP COLUMN `inbound_call_enabled`');
  }
  if (await hasColumn(conn, 'business_settings', 'platform_version')) {
    await conn.query('ALTER TABLE `business_settings` DROP COLUMN `platform_version`');
  }
  if (await hasColumn(conn, 'business_settings', 'platform')) {
    await conn.query('ALTER TABLE `business_settings` DROP COLUMN `platform`');
  }
}

module.exports = {
  id: '001_sync_runtime_schema',
  up,
  down
};
