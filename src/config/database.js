'use strict';

/**
 * Dialyra Database Connection Pool
 * 
 * Thread-Safe Singleton Pattern using mysql2/promise:
 * Guarantees exactly one database connection pool exists across the entire Node.js runtime.
 * Protects against connection leaks, duplicate pool creations, and provides centralized lifecycle management.
 */

require('dotenv').config();
const mysql = require('mysql2/promise');

class DatabaseConnection {
  constructor() {
    if (DatabaseConnection._instance) {
      return DatabaseConnection._instance;
    }

    this._pool = mysql.createPool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: parseInt(process.env.DB_PORT, 10) || 3306,
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'dialyra_management',
      waitForConnections: true,
      connectionLimit: parseInt(process.env.DB_POOL_LIMIT, 10) || 15,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      charset: 'utf8mb4'
    });

    DatabaseConnection._instance = this;
    Object.freeze(this);
  }

  /**
   * Thread-safe / runtime-safe singleton accessor.
   * @returns {DatabaseConnection}
   */
  static getInstance() {
    if (!DatabaseConnection._instance) {
      DatabaseConnection._instance = new DatabaseConnection();
    }
    return DatabaseConnection._instance;
  }

  /**
   * Direct access to underlying mysql2 connection pool.
   */
  get pool() {
    return this._pool;
  }

  /**
   * Execute parameterized SQL query safely.
   * @param {string} sql 
   * @param {Array<any>} [params] 
   * @returns {Promise<[any, any]>}
   */
  async query(sql, params) {
    return this._pool.query(sql, params);
  }

  /**
   * Acquire a dedicated connection for ACID transactions.
   * @returns {Promise<mysql.PoolConnection>}
   */
  async getConnection() {
    return this._pool.getConnection();
  }

  /**
   * Connection health diagnostic check.
   * @returns {Promise<boolean>}
   */
  async checkHealth() {
    try {
      const [rows] = await this._pool.query('SELECT 1 AS healthy');
      return !!(rows && rows[0] && rows[0].healthy === 1);
    } catch (err) {
      console.error('❌ Database Health Check Failed:', err.message);
      return false;
    }
  }

  /**
   * Gracefully close pool during graceful shutdown or test teardown.
   */
  async close() {
    if (this._pool) {
      await this._pool.end();
      DatabaseConnection._instance = null;
    }
  }
}

// Instantiate initial global singleton instance
DatabaseConnection.getInstance();

// Delegate exported helpers dynamically so re-initialization after close() never uses a stale pool
module.exports = {
  DatabaseConnection,
  getInstance: () => DatabaseConnection.getInstance(),
  get pool() {
    return DatabaseConnection.getInstance().pool;
  },
  query: (sql, params) => DatabaseConnection.getInstance().query(sql, params),
  getConnection: () => DatabaseConnection.getInstance().getConnection(),
  checkHealth: () => DatabaseConnection.getInstance().checkHealth(),
  close: () => DatabaseConnection.getInstance().close()
};
