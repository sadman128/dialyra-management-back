'use strict';

/**
 * Database Initialization and Seed Script
 * Creates dialyra_middleware database and the 9 core tables with fresh mock data.
 */

require('dotenv').config();
const mysql = require('mysql2/promise');

async function initializeDatabase() {
  const host = process.env.DB_HOST || '127.0.0.1';
  const port = parseInt(process.env.DB_PORT, 10) || 3306;
  const user = process.env.DB_USER || 'root';
  const password = process.env.DB_PASSWORD || '';
  const dbName = process.env.DB_NAME || 'dialyra_management';

  console.log(`\n========================================================`);
  console.log(`🔌 Connecting to MySQL server at ${host}:${port}...`);
  console.log(`========================================================\n`);

  // 1. Connect without database to ensure DB creation
  const rootConn = await mysql.createConnection({ host, port, user, password });
  await rootConn.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  console.log(`✅ Database \`${dbName}\` ensured.`);
  await rootConn.end();

  // 2. Connect to the specific database
  const db = await mysql.createConnection({ host, port, user, password, database: dbName });

  try {
    await db.query('SET FOREIGN_KEY_CHECKS = 0;');

    console.log('🔨 Creating tables...');

    // 1. business_settings
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`business_settings\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`external_business_id\` bigint(20) unsigned NOT NULL,
        \`user_id\` bigint(20) unsigned DEFAULT NULL,
        \`business_code\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`domain\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`platform\` varchar(32) COLLATE utf8mb4_unicode_ci DEFAULT 'woocommerce',
        \`platform_version\` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT '11.3.1',
        \`default_country_code\` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '+880',
        \`timezone\` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'Asia/Dhaka',
        \`call_enabled\` tinyint(1) NOT NULL DEFAULT 1,
        \`inbound_call_enabled\` tinyint(1) NOT NULL DEFAULT 0,
        \`instant_call\` tinyint(1) NOT NULL DEFAULT 0,
        \`concurrent_calls\` tinyint(3) unsigned NOT NULL DEFAULT 1,
        \`auto_retry\` tinyint(1) NOT NULL DEFAULT 1,
        \`retry_delay_mins\` smallint(5) unsigned NOT NULL DEFAULT 5,
        \`call_delay_mins\` int(10) unsigned NOT NULL DEFAULT 0,
        \`max_retry\` tinyint(3) unsigned NOT NULL DEFAULT 2,
        \`default_flow_id\` bigint(20) unsigned NOT NULL,
        \`callback_url\` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`callback_secret\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`dialyra_token\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`order_status_actions\` json DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_external_business_id\` (\`external_business_id\`),
        UNIQUE KEY \`uq_biz_code\` (\`business_code\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 1b. dnc_list (linked to business_settings)
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`dnc_list\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`phone\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`reason\` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT 'Customer requested opt-out',
        \`added_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_dnc_biz_phone\` (\`business_id\`, \`phone\`),
        KEY \`ix_dnc_business\` (\`business_id\`),
        CONSTRAINT \`fk_dnc_business\` FOREIGN KEY (\`business_id\`)
          REFERENCES \`business_settings\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 2. business_hours
    await db.query(`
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
        CONSTRAINT \`fk_bh_business\` FOREIGN KEY (\`business_id\`) 
          REFERENCES \`business_settings\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 3. business_hour_days
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`business_hour_days\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_hour_id\` bigint(20) unsigned NOT NULL,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`day_of_week\` enum('Sat','Sun','Mon','Tue','Wed','Thu','Fri') COLLATE utf8mb4_unicode_ci NOT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_bh_day\` (\`business_hour_id\`, \`day_of_week\`),
        KEY \`ix_bhd_lookup\` (\`business_id\`, \`day_of_week\`),
        CONSTRAINT \`fk_bhd_schedule\` FOREIGN KEY (\`business_hour_id\`) 
          REFERENCES \`business_hours\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 4. products
    await db.query(`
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

    // 5. product_flow_list
    await db.query(`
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
        CONSTRAINT \`fk_pfl_product\` FOREIGN KEY (\`product_id\`) 
          REFERENCES \`products\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 6. orders
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`orders\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned NOT NULL,
        \`external_order_id\` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`external_order_status\` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`customer_name\` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`customer_phone\` varchar(32) COLLATE utf8mb4_unicode_ci NOT NULL,
        \`delivery_address\` text COLLATE utf8mb4_unicode_ci DEFAULT NULL,
        \`order_total\` decimal(12,2) NOT NULL DEFAULT 0.00,
        \`call_status\` enum('pending','no_auto_call','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed','dnc','call_suppressed','deleted') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
        \`retry_count\` tinyint(3) unsigned NOT NULL DEFAULT 0,
        \`next_retry_at\` datetime DEFAULT NULL,
        \`resolved_flow_id\` bigint(20) unsigned NOT NULL,
        \`callback_status\` enum('pending','sent','failed','not_required') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
        \`callback_sent_at\` datetime DEFAULT NULL,
        \`order_data\` json DEFAULT NULL,
        \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uq_biz_ext_order\` (\`business_id\`, \`external_order_id\`),
        KEY \`ix_orders_lookup\` (\`business_id\`, \`call_status\`, \`next_retry_at\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 7. order_items
    await db.query(`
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
        CONSTRAINT \`fk_oi_order\` FOREIGN KEY (\`order_id\`) 
          REFERENCES \`orders\` (\`id\`) ON DELETE CASCADE,
        CONSTRAINT \`fk_oi_product\` FOREIGN KEY (\`product_id\`) 
          REFERENCES \`products\` (\`id\`) ON DELETE SET NULL
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 8. call_queue
    await db.query(`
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
        CONSTRAINT \`fk_queue_order\` FOREIGN KEY (\`order_id\`) 
          REFERENCES \`orders\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 9. call_history
    await db.query(`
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
        CONSTRAINT \`fk_history_order\` FOREIGN KEY (\`order_id\`) 
          REFERENCES \`orders\` (\`id\`) ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 10. log (Event & Audit Logging)
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`log\` (
        \`id\` bigint(20) unsigned NOT NULL AUTO_INCREMENT,
        \`business_id\` bigint(20) unsigned DEFAULT NULL,
        \`type\` enum('success', 'error', 'caution') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'success',
        \`message\` text COLLATE utf8mb4_unicode_ci NOT NULL,
        \`context\` json DEFAULT NULL,
        \`timedate\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        KEY \`ix_log_biz\` (\`business_id\`),
        KEY \`ix_log_type\` (\`type\`),
        KEY \`ix_log_timedate\` (\`timedate\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    // 11. engine_capacity (Global Main Engine concurrency tracker)
    await db.query(`
      CREATE TABLE IF NOT EXISTS \`engine_capacity\` (
        \`id\` tinyint(3) unsigned NOT NULL,
        \`max_concurrent_calls\` int(10) unsigned NOT NULL DEFAULT 20,
        \`available_calls\` int(10) unsigned NOT NULL DEFAULT 20,
        \`last_synced_at\` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);
    await db.query(`
      INSERT INTO \`engine_capacity\` (\`id\`, \`max_concurrent_calls\`, \`available_calls\`)
      VALUES (1, 20, 20)
      ON DUPLICATE KEY UPDATE \`id\` = \`id\`;
    `);

    await db.query('SET FOREIGN_KEY_CHECKS = 1;');
    console.log('✅ Core tables verified and ready.');

    // 1. Single Business Settings
    // Brand new clean business code: apex_mart_77
    const NEW_BUSINESS_CODE = 'apex_mart_77';
    await db.query(`
      INSERT INTO \`business_settings\` (
        \`id\`, \`external_business_id\`, \`user_id\`, \`business_code\`, \`domain\`, \`default_country_code\`, \`timezone\`,
        \`call_enabled\`, \`instant_call\`, \`concurrent_calls\`, \`auto_retry\`,
        \`retry_delay_mins\`, \`max_retry\`, \`default_flow_id\`, \`callback_url\`,
        \`callback_secret\`
      ) VALUES (
        1, 1, 1, ?, 'apexmartbd.com', '+880', 'Asia/Dhaka',
        1, 0, 2, 1,
        10, 2, 101, 'https://apexmartbd.com/wp-json/dialyra/v1/callback',
        'whsec_apex_prod_key_77'
      ) ON DUPLICATE KEY UPDATE 
        \`business_code\` = VALUES(\`business_code\`),
        \`domain\` = VALUES(\`domain\`),
        \`concurrent_calls\` = VALUES(\`concurrent_calls\`),
        \`default_flow_id\` = VALUES(\`default_flow_id\`);
    `, [NEW_BUSINESS_CODE]);
    await db.query(`
      INSERT IGNORE INTO \`dnc_list\` (\`business_id\`, \`phone\`, \`reason\`)
      VALUES (1, '+8801900000000', 'Seeded opt-out'), (1, '+8801700000000', 'Seeded opt-out');
    `);
    console.log(`✅ Business #1 seeded with business_code: '${NEW_BUSINESS_CODE}'`);

    // 2. Business Hours: 9 AM to 9 PM (09:00 to 21:00)
    await db.query(`
      INSERT INTO \`business_hours\` (\`id\`, \`business_id\`, \`name\`, \`start_time\`, \`end_time\`, \`is_active\`)
      VALUES (1, 1, 'Standard Calling Window', '09:00:00', '21:00:00', 1)
      ON DUPLICATE KEY UPDATE \`start_time\` = '09:00:00', \`end_time\` = '21:00:00', \`is_active\` = 1;
    `);

    // 3. Business Hour Days: 6 days (Sat, Sun, Mon, Tue, Wed, Thu)
    await db.query('DELETE FROM `business_hour_days` WHERE `business_hour_id` = 1;');
    await db.query(`
      INSERT INTO \`business_hour_days\` (\`business_hour_id\`, \`business_id\`, \`day_of_week\`)
      VALUES 
        (1, 1, 'Sat'),
        (1, 1, 'Sun'),
        (1, 1, 'Mon'),
        (1, 1, 'Tue'),
        (1, 1, 'Wed'),
        (1, 1, 'Thu');
    `);
    console.log('✅ Schedule seeded: 6 Days (Sat - Thu) from 09:00:00 to 21:00:00 (Friday OFF)');

    // 4. Products Mock Data
    await db.query(`
      INSERT INTO \`products\` (\`id\`, \`business_id\`, \`external_product_id\`, \`sku\`, \`name\`, \`price\`, \`is_active\`)
      VALUES 
        (1, 1, '101', 'JKT-BLU-01', 'Men Denim Jacket Blue', 1850.00, 1),
        (2, 1, '102', 'WTC-GLD-02', 'Classic Analog Watch Gold', 3200.00, 1),
        (3, 1, '103', 'EAR-BLK-03', 'Wireless Bluetooth Earbuds', 1450.00, 1),
        (4, 1, '104', 'SHT-WHT-04', 'Pure Cotton Formal Shirt', 1200.00, 1)
      ON DUPLICATE KEY UPDATE \`name\` = VALUES(\`name\`), \`price\` = VALUES(\`price\`);
    `);
    console.log('✅ 4 Mock products seeded (Jacket, Watch, Earbuds, Shirt).');

    // 5. Product Flow Override
    await db.query(`
      INSERT INTO \`product_flow_list\` (\`id\`, \`business_id\`, \`product_id\`, \`flow_id\`)
      VALUES (1, 1, 2, 102)
      ON DUPLICATE KEY UPDATE \`flow_id\` = 102;
    `);
    console.log('✅ Product Flow override: Product #2 (Watch) mapped to VIP Flow #102.');

    console.log('\n========================================================');
    console.log('🎉 DATABASE SETUP & SEEDING COMPLETED SUCCESSFULLY!');
    console.log(`   Active Business Code : ${NEW_BUSINESS_CODE}`);
    console.log(`   Store Domain         : apexmartbd.com`);
    console.log(`   Schedule             : 6 Days (Sat, Sun, Mon, Tue, Wed, Thu)`);
    console.log(`   Calling Window       : 09:00:00 - 21:00:00`);
    console.log(`   Concurrent Calls     : 2`);
    console.log(`   Default Flow ID      : 101`);
    console.log('========================================================\n');

  } catch (err) {
    console.error('❌ Database initialization error:', err);
    throw err;
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  initializeDatabase()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

module.exports = initializeDatabase;
