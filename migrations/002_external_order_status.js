'use strict';

/**
 * Migration 002: External Order Status Mapping & 'call_suppressed' Enum Value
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

async function up(conn) {
  if (!(await hasColumn(conn, 'business_settings', 'order_status_actions'))) {
    await conn.query(
      'ALTER TABLE `business_settings` ADD COLUMN `order_status_actions` json DEFAULT NULL AFTER `dialyra_token`'
    );
  }

  if (!(await hasColumn(conn, 'orders', 'external_order_status'))) {
    await conn.query(
      'ALTER TABLE `orders` ADD COLUMN `external_order_status` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `external_order_id`'
    );
  }

  await conn.query(
    "ALTER TABLE `orders` MODIFY COLUMN `call_status` enum('pending','no_auto_call','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed','dnc','call_suppressed','deleted') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending'"
  );
}

async function down(conn) {
  await conn.query("UPDATE `orders` SET `call_status` = 'no_auto_call' WHERE `call_status` = 'call_suppressed'");
  await conn.query(
    "ALTER TABLE `orders` MODIFY COLUMN `call_status` enum('pending','no_auto_call','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed','dnc','deleted') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending'"
  );

  if (await hasColumn(conn, 'orders', 'external_order_status')) {
    await conn.query('ALTER TABLE `orders` DROP COLUMN `external_order_status`');
  }

  if (await hasColumn(conn, 'business_settings', 'order_status_actions')) {
    await conn.query('ALTER TABLE `business_settings` DROP COLUMN `order_status_actions`');
  }
}

module.exports = { id: '002_external_order_status', up, down };
