'use strict';

/**
 * Isolated Test Database Manager (`dialyra_test`)
 * Never touches `dialyra_management` or production credentials.
 * Synchronizes schema cleanly from current schema DDL and provides deterministic reset/seeding.
 */

const mysql = require('mysql2/promise');

const TEST_DB_NAME = 'dialyra_test';
const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: parseInt(process.env.DB_PORT, 10) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || ''
};

// Force backend modules loaded in test processes to target dialyra_test ONLY
process.env.DB_NAME = TEST_DB_NAME;

async function ensureTestDatabase() {
  const rootConn = await mysql.createConnection(DB_CONFIG);
  await rootConn.query(`CREATE DATABASE IF NOT EXISTS \`${TEST_DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  await rootConn.end();

  const conn = await mysql.createConnection({ ...DB_CONFIG, database: TEST_DB_NAME });
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0;');

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`business_settings\` (
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`business_code\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`domain\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`platform\` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT 'woocommerce',
        \`platform_version\` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT '11.3.1',
        \`default_country_code\` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '+880',
        \`timezone\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'Asia/Dhaka',
        \`call_enabled\` tinyint(1) NOT NULL DEFAULT 1,
        \`inbound_call_enabled\` tinyint(1) NOT NULL DEFAULT 0,
        \`instant_call\` tinyint(1) NOT NULL DEFAULT 0,
        \`concurrent_calls\` tinyint(3) unsigned NOT NULL DEFAULT 2,
        \`auto_retry\` tinyint(1) NOT NULL DEFAULT 1,
        \`retry_delay_mins\` smallint(5) unsigned NOT NULL DEFAULT 5,
        \`call_delay_mins\` int(10) unsigned NOT NULL DEFAULT 0,
        \`max_retry\` tinyint(3) unsigned NOT NULL DEFAULT 2,
        \`default_flow_id\` bigint(20) unsigned NOT NULL DEFAULT 101,
        \`callback_url\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`callback_secret\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`dnc_list\` longtext COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`business_id\`),
        UNIQUE KEY \`uq_biz_code\` (\`business_code\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`dnc_list\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`phone\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`reason\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT 'Customer requested opt-out',
        \`added_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_dnc_biz_phone\` (\`business_id\`, \`phone\`),
        KEY \`ix_dnc_business\` (\`business_id\`),
        CONSTRAINT \`fk_test_dnc_business\` FOREIGN KEY (\`business_id\`)
          REFERENCES \`business_settings\` (\`business_id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`business_hours\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`name\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'Calling Window',
        \`start_time\` time NOT NULL,
        \`end_time\` time NOT NULL,
        \`is_active\` tinyint(1) NOT NULL DEFAULT 1,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`ix_bh_business\` (\`business_id\`, \`is_active\`),
        CONSTRAINT \`fk_test_bh_business\` FOREIGN KEY (\`business_id\`)
          REFERENCES \`business_settings\` (\`business_id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`business_hour_days\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_hour_id\` bigint(20) unsigned NOT NULL,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`day_of_week\` enum('Sat','Sun','Mon','Tue','Wed','Thu','Fri') COLLATE utf8mb4_unicode_ci NOT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_bh_day\` (\`business_hour_id\`, \`day_of_week\`),
        KEY \`ix_bhd_lookup\` (\`business_id\`, \`day_of_week\`),
        CONSTRAINT \`fk_test_bhd_schedule\` FOREIGN KEY (\`business_hour_id\`)
          REFERENCES \`business_hours\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`products\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`external_product_id\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`sku\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`price\` decimal(12,2) NOT NULL DEFAULT 0.00,
        \`is_active\` tinyint(1) NOT NULL DEFAULT 1,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_biz_ext_product\` (\`business_id\`, \`external_product_id\`),
        KEY \`ix_products_business\` (\`business_id\`, \`is_active\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`product_flow_list\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`product_id\` bigint(20) unsigned NOT NULL,
        \`flow_id\` bigint(20) unsigned NOT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_product_flow\` (\`product_id\`),
        KEY \`ix_pfl_biz\` (\`business_id\`),
        CONSTRAINT \`fk_test_pfl_product\` FOREIGN KEY (\`product_id\`)
          REFERENCES \`products\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`orders\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`external_order_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`customer_name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`customer_phone\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`delivery_address\` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`order_total\` decimal(12,2) NOT NULL DEFAULT 0.00,
        \`call_status\` enum('pending','no_auto_call','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed','dnc') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
        \`retry_count\` tinyint(3) unsigned NOT NULL DEFAULT 0,
        \`next_retry_at\` datetime DEFAULT NULL,
        \`resolved_flow_id\` bigint(20) unsigned NOT NULL,
        \`callback_status\` enum('pending','sent','failed','not_required') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
        \`callback_sent_at\` datetime DEFAULT NULL,
        \`order_data\` longtext COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_biz_ext_order\` (\`business_id\`, \`external_order_id\`),
        KEY \`ix_orders_lookup\` (\`business_id\`, \`call_status\`, \`next_retry_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`order_items\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`order_id\` bigint(20) unsigned NOT NULL,
        \`product_id\` bigint(20) unsigned DEFAULT NULL,
        \`product_name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`unit_price\` decimal(12,2) NOT NULL,
        \`quantity\` int(10) unsigned NOT NULL DEFAULT 1,
        \`subtotal\` decimal(12,2) NOT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`ix_oi_order\` (\`order_id\`),
        CONSTRAINT \`fk_test_oi_order\` FOREIGN KEY (\`order_id\`)
          REFERENCES \`orders\` (\`id\`) ON DELETE CASCADE,
        CONSTRAINT \`fk_test_oi_product\` FOREIGN KEY (\`product_id\`)
          REFERENCES \`products\` (\`id\`) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`call_queue\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`order_id\` bigint(20) unsigned NOT NULL,
        \`customer_phone\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`flow_id\` bigint(20) unsigned NOT NULL,
        \`call_id\` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`db_time\` datetime DEFAULT NULL,
        \`status\` enum('queued','engaged','retry') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'queued',
        \`attempt_count\` tinyint(3) unsigned NOT NULL DEFAULT 0,
        \`next_attempt_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_queue_order\` (\`order_id\`),
        KEY \`ix_queue_fifo\` (\`business_id\`, \`status\`, \`next_attempt_at\`, \`id\`),
        CONSTRAINT \`fk_test_queue_order\` FOREIGN KEY (\`order_id\`)
          REFERENCES \`orders\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      CREATE TABLE IF NOT EXISTS \`call_history\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`order_id\` bigint(20) unsigned NOT NULL,
        \`call_session_id\` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`attempt_number\` tinyint(3) unsigned NOT NULL DEFAULT 1,
        \`call_status\` enum('completed','no_answer','busy','failed','transferred') COLLATE utf8mb4_unicode_ci NOT NULL,
        \`customer_response\` varchar(50) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'none',
        \`dtmf_key\` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`duration_seconds\` int(10) unsigned NOT NULL DEFAULT 0,
        \`billsec\` int(10) unsigned NOT NULL DEFAULT 0,
        \`cost_amount\` decimal(8,2) NOT NULL DEFAULT 0.00,
        \`recording_url\` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_call_session_id\` (\`call_session_id\`),
        KEY \`ix_history_order\` (\`order_id\`),
        KEY \`ix_history_business\` (\`business_id\`, \`created_at\`),
        CONSTRAINT \`fk_test_history_order\` FOREIGN KEY (\`order_id\`)
          REFERENCES \`orders\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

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
      CREATE TABLE IF NOT EXISTS \`log\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned DEFAULT NULL,
        \`type\` enum('success','error','caution') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'success',
        \`message\` text COLLATE utf8mb4_unicode_ci NOT NULL,
        \`context\` longtext COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`timedate\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`ix_log_biz\` (\`business_id\`),
        KEY \`ix_log_type\` (\`type\`),
        KEY \`ix_log_timedate\` (\`timedate\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    await conn.query(`
      ALTER TABLE \`orders\`
      MODIFY COLUMN \`call_status\` enum('pending','no_auto_call','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed','dnc') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending';
    `).catch(() => {});

    await conn.query('SET FOREIGN_KEY_CHECKS = 1;');
  } finally {
    await conn.end();
  }
}

async function resetAndSeedTestDatabase(connOrPool) {
  await connOrPool.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const tbl of ['call_history', 'call_queue', 'order_items', 'orders', 'product_flow_list', 'products', 'dnc_list', 'business_hour_days', 'business_hours', 'business_settings', 'engine_capacity', 'log']) {
    await connOrPool.query(`TRUNCATE TABLE \`${tbl}\``);
  }
  await connOrPool.query('SET FOREIGN_KEY_CHECKS = 1');

  await connOrPool.query(`
    INSERT INTO \`business_settings\` (
      \`business_id\`, \`business_code\`, \`domain\`, \`platform\`, \`platform_version\`,
      \`default_country_code\`, \`timezone\`, \`call_enabled\`, \`inbound_call_enabled\`,
      \`instant_call\`, \`concurrent_calls\`, \`auto_retry\`, \`retry_delay_mins\`,
      \`call_delay_mins\`, \`max_retry\`, \`default_flow_id\`, \`callback_url\`, \`dnc_list\`
    ) VALUES
      (1, 'test_biz_1', 'store1.test', 'custom', '1.0.0', '+880', 'Asia/Dhaka', 1, 0, 0, 5, 1, 5, 0, 2, 101, NULL, NULL),
      (2, 'test_biz_2', 'store2.test', 'woocommerce', '11.3.1', '+880', 'Asia/Dhaka', 1, 0, 0, 2, 1, 5, 0, 2, 102, NULL, NULL)
  `);

  await connOrPool.query(`
    INSERT INTO \`products\` (\`id\`, \`business_id\`, \`external_product_id\`, \`sku\`, \`name\`, \`price\`, \`is_active\`) VALUES
      (1, 1, '101', 'SKU-101', 'Test Jacket', 1500.00, 1),
      (2, 1, '102', 'SKU-102', 'Test Watch VIP', 3500.00, 1),
      (3, 2, '201', 'SKU-201', 'Store 2 Shirt', 900.00, 1)
  `);

  await connOrPool.query(`
    INSERT INTO \`product_flow_list\` (\`id\`, \`business_id\`, \`product_id\`, \`flow_id\`) VALUES
      (1, 1, 2, 102)
  `);

  await connOrPool.query(`
    INSERT INTO \`engine_capacity\` (\`id\`, \`max_concurrent_calls\`, \`available_calls\`) VALUES (1, 20, 20)
  `);
}

module.exports = {
  TEST_DB_NAME,
  ensureTestDatabase,
  resetAndSeedTestDatabase
};
