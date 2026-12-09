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

  const srcDbName = process.env.PROD_DB_NAME || 'dialyra_management';
  const srcConn = await mysql.createConnection({ ...DB_CONFIG, database: srcDbName });
  const conn = await mysql.createConnection({ ...DB_CONFIG, database: TEST_DB_NAME });
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0;');
    const [existingTables] = await conn.query('SHOW TABLES');
    for (const row of existingTables) {
      const tblName = Object.values(row)[0];
      await conn.query(`DROP TABLE IF EXISTS \`${tblName}\``);
    }

    const [srcTables] = await srcConn.query('SHOW FULL TABLES WHERE Table_type = "BASE TABLE"');
    for (const row of srcTables) {
      const tblName = Object.values(row)[0];
      const [ddlRows] = await srcConn.query(`SHOW CREATE TABLE \`${tblName}\``);
      const ddl = ddlRows[0]['Create Table'].replace(/\sAUTO_INCREMENT=\d+/i, '');
      await conn.query(ddl);
    }
    await conn.query('SET FOREIGN_KEY_CHECKS = 1;');
  } finally {
    await srcConn.end();
    await conn.end();
  }
}

async function resetAndSeedTestDatabase(connOrPool) {
  await connOrPool.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const tbl of ['call_history', 'call_queue', 'order_items', 'orders', 'product_flow_list', 'products', 'dnc_list', 'business_hour_days', 'business_hours', 'call_concurrency', 'business_settings', 'log']) {
    await connOrPool.query(`TRUNCATE TABLE \`${tbl}\``).catch(() => {});
  }
  await connOrPool.query('SET FOREIGN_KEY_CHECKS = 1');

  await connOrPool.query(`
    INSERT INTO \`business_settings\` (
      \`id\`, \`external_business_id\`, \`business_code\`, \`domain\`, \`platform\`, \`platform_version\`,
      \`default_country_code\`, \`timezone\`, \`call_enabled\`, \`inbound_call_enabled\`,
      \`instant_call\`, \`concurrent_calls\`, \`auto_retry\`, \`retry_delay_mins\`,
      \`call_delay_mins\`, \`max_retry\`, \`default_flow_id\`, \`callback_url\`
    ) VALUES
      (1, 1, 'test_biz_1', 'store1.test', 'custom', '1.0.0', '+880', 'Asia/Dhaka', 1, 0, 0, 5, 1, 5, 0, 2, 101, NULL),
      (2, 2, 'test_biz_2', 'store2.test', 'woocommerce', '11.3.1', '+880', 'Asia/Dhaka', 1, 0, 0, 2, 1, 5, 0, 2, 102, NULL)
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
    INSERT INTO \`call_concurrency\` (\`business_id\`, \`external_business_id\`, \`active_calls\`, \`max_concurrent_calls\`) VALUES
      (1, 1, 0, 20),
      (2, 2, 0, 20)
  `);
}

module.exports = {
  TEST_DB_NAME,
  ensureTestDatabase,
  resetAndSeedTestDatabase
};
