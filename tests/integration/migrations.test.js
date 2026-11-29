'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const mysql = require('mysql2/promise');
const { runMigrations } = require('../../migrations/runner');

const MIG_DB = 'dialyra_test_mig';
const DB_CONF = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: parseInt(process.env.DB_PORT, 10) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || ''
};

describe('BUG-12 & Phase 10: Reversible Schema Migrations (Up / Down / Up)', () => {
  after(async () => {
    const conn = await mysql.createConnection(DB_CONF);
    await conn.query(`DROP DATABASE IF EXISTS \`${MIG_DB}\``);
    await conn.end();
  });

  it('migrates legacy schema up -> seeded DNC down -> up cleanly with zero errors', async () => {
    const root = await mysql.createConnection(DB_CONF);
    await root.query(`DROP DATABASE IF EXISTS \`${MIG_DB}\``);
    await root.query(`CREATE DATABASE \`${MIG_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    await root.end();

    const conn = await mysql.createConnection({ ...DB_CONF, database: MIG_DB });
    try {
      // Seed minimal legacy tables matching pre-migration schema
      await conn.query(`
        CREATE TABLE business_settings (
          business_id bigint unsigned PRIMARY KEY,
          business_code varchar(32) NOT NULL,
          domain varchar(255) DEFAULT NULL,
          call_enabled tinyint(1) NOT NULL DEFAULT 1,
          retry_delay_mins smallint unsigned NOT NULL DEFAULT 5
        )
      `);
      await conn.query(`
        CREATE TABLE orders (
          id bigint unsigned AUTO_INCREMENT PRIMARY KEY,
          business_id bigint unsigned NOT NULL,
          external_order_id varchar(100) NOT NULL,
          call_status enum('pending','queued','calling','retry_scheduled','confirmed','cancelled','transferred','failed') NOT NULL DEFAULT 'pending'
        )
      `);
      await conn.query(`
        CREATE TABLE call_queue (
          id bigint unsigned AUTO_INCREMENT PRIMARY KEY,
          order_id bigint unsigned NOT NULL,
          flow_id bigint unsigned NOT NULL,
          status enum('queued','engaged','retry') NOT NULL DEFAULT 'queued'
        )
      `);
      await conn.query(`
        CREATE TABLE call_history (
          id bigint unsigned AUTO_INCREMENT PRIMARY KEY,
          order_id bigint unsigned NOT NULL,
          call_session_id varchar(100) DEFAULT NULL
        )
      `);

      // 1. Apply UP migration
      const up1 = await runMigrations('up', conn);
      assert.deepEqual(up1.executed, ['001_sync_runtime_schema']);

      // Verify runtime columns & engine_capacity exist and DNC enum works
      await conn.query("INSERT INTO orders (business_id, external_order_id, call_status) VALUES (1, 'M1', 'dnc')");
      const [cap] = await conn.query('SELECT available_calls FROM engine_capacity WHERE id = 1');
      assert.equal(cap[0].available_calls, 20);

      // Verify idempotent re-run does nothing
      const upRepeat = await runMigrations('up', conn);
      assert.deepEqual(upRepeat.executed, []);

      // 2. Apply DOWN migration cleanly even with seeded 'dnc' order
      const downRes = await runMigrations('down', conn);
      assert.deepEqual(downRes.reverted, ['001_sync_runtime_schema']);
      const [ordAfterDown] = await conn.query("SELECT call_status FROM orders WHERE external_order_id = 'M1'");
      assert.equal(ordAfterDown[0].call_status, 'pending');

      // 3. Re-apply UP migration cleanly
      const up2 = await runMigrations('up', conn);
      assert.deepEqual(up2.executed, ['001_sync_runtime_schema']);
    } finally {
      await conn.end();
    }
  });
});
