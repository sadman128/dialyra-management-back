'use strict';

/**
 * Cron Concurrency Repository
 * Reconciles `engine_capacity` against live Main Engine SIP trunks API.
 */

const db = require('../../config/database');
const engineClient = require('../../utils/engineClient');

class CronConcurrencyRepository {
  async fetchMainEngineTrunks() {
    return engineClient.fetchSipTrunks(15000);
  }

  async getCurrentCapacity() {
    const [rows] = await db.query('SELECT * FROM `engine_capacity` WHERE `id` = 1 LIMIT 1');
    return rows[0] || { id: 1, max_concurrent_calls: 20, available_calls: 0 };
  }

  async updateCapacity(maxConcurrent, availableCalls) {
    await db.query(`
      INSERT INTO \`engine_capacity\` (\`id\`, \`max_concurrent_calls\`, \`available_calls\`, \`last_synced_at\`)
      VALUES (1, ?, ?, NOW())
      ON DUPLICATE KEY UPDATE
        \`max_concurrent_calls\` = VALUES(\`max_concurrent_calls\`),
        \`available_calls\` = VALUES(\`available_calls\`),
        \`last_synced_at\` = NOW()
    `, [maxConcurrent, availableCalls]);
  }

  async setCapacityZero() {
    await db.query(`
      UPDATE \`engine_capacity\`
      SET \`available_calls\` = 0,
          \`last_synced_at\` = NOW()
      WHERE \`id\` = 1
    `);
  }
}

module.exports = new CronConcurrencyRepository();
