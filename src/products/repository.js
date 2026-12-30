'use strict';

/**
 * Product Repository
 * Handles database operations for the `products` and `product_flow_list` tables.
 */

const db = require('../config/database');

class ProductRepository {
  /**
   * Find active products by their external product IDs for a given business.
   * 
   * @param {number} businessId 
   * @param {string[]} externalProductIds 
   * @returns {Promise<Array<Object>>} Matching product rows
   */
  async findByExternalIds(businessId, externalProductIds) {
    if (!externalProductIds || externalProductIds.length === 0) {
      return [];
    }

    const [rows] = await db.query(`
      SELECT 
        id, 
        business_id, 
        external_product_id, 
        sku, 
        name, 
        price, 
        is_active 
      FROM \`products\`
      WHERE \`business_id\` = ? 
        AND \`external_product_id\` IN (?)
        AND \`is_active\` = 1
    `, [businessId, externalProductIds]);

    return rows;
  }

  /**
   * Find a single active product by external product ID.
   * 
   * @param {number} businessId 
   * @param {string} externalProductId 
   * @returns {Promise<Object|null>}
   */
  async findByExternalId(businessId, externalProductId) {
    const [rows] = await db.query(`
      SELECT 
        id, 
        business_id, 
        external_product_id, 
        sku, 
        name, 
        price, 
        is_active 
      FROM \`products\`
      WHERE \`business_id\` = ? 
        AND \`external_product_id\` = ?
        AND \`is_active\` = 1
      LIMIT 1
    `, [businessId, String(externalProductId)]);

    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Find active products by their SKUs for a given business.
   * 
   * @param {number} businessId 
   * @param {string[]} skus 
   * @returns {Promise<Array<Object>>}
   */
  async findBySkus(businessId, skus) {
    if (!skus || skus.length === 0) {
      return [];
    }

    const [rows] = await db.query(`
      SELECT 
        id, 
        business_id, 
        external_product_id, 
        sku, 
        name, 
        price, 
        is_active 
      FROM \`products\`
      WHERE \`business_id\` = ? 
        AND \`sku\` IN (?)
        AND \`is_active\` = 1
    `, [businessId, skus]);

    return rows;
  }

  /**
   * Idempotent upsert of a product from an inbound platform webhook (create/update).
   */
  async upsertProductFromWebhook(businessId, productDto) {
    const extId = String(productDto.external_product_id).trim();
    const isActive = productDto.is_active === false ? 0 : 1;
    await db.query(`
      INSERT INTO \`products\` (
        \`business_id\`,
        \`external_product_id\`,
        \`sku\`,
        \`name\`,
        \`price\`,
        \`is_active\`,
        \`created_at\`,
        \`updated_at\`
      ) VALUES (?, ?, ?, ?, ?, ?, NOW(), NOW())
      ON DUPLICATE KEY UPDATE
        \`sku\` = COALESCE(VALUES(\`sku\`), \`sku\`),
        \`name\` = VALUES(\`name\`),
        \`price\` = VALUES(\`price\`),
        \`is_active\` = VALUES(\`is_active\`),
        \`updated_at\` = NOW()
    `, [
      businessId,
      extId,
      productDto.sku || extId,
      productDto.name || `Product #${extId}`,
      Number(productDto.price || 0),
      isActive
    ]);
    return this.findByExternalId(businessId, extId);
  }

  /**
   * Async-safe batch insert for missing products discovered in order line_items.
   * Uses INSERT IGNORE so concurrent orders never collide.
   */
  async insertMissingProductsBatch(businessId, missingItems = []) {
    if (!missingItems || missingItems.length === 0) return;
    const values = missingItems.map((it) => {
      const extId = String(it.external_product_id).trim();
      return [
        businessId,
        extId,
        it.sku || extId,
        it.name || `Product #${extId}`,
        Number(it.price || 0),
        1
      ];
    });
    await db.query(`
      INSERT IGNORE INTO \`products\` (
        \`business_id\`,
        \`external_product_id\`,
        \`sku\`,
        \`name\`,
        \`price\`,
        \`is_active\`,
        \`created_at\`,
        \`updated_at\`
      ) VALUES ${values.map(() => '(?, ?, ?, ?, ?, ?, NOW(), NOW())').join(', ')}
    `, values.flat());
  }

  /**
   * Soft-delete or restore a product via is_active flag (scoped by business_id).
   */
  async setProductActiveStatus(businessId, externalProductId, isActive) {
    const [result] = await db.query(`
      UPDATE \`products\`
      SET \`is_active\` = ?, \`updated_at\` = NOW()
      WHERE \`business_id\` = ? AND \`external_product_id\` = ?
    `, [isActive ? 1 : 0, businessId, String(externalProductId).trim()]);
    return result.affectedRows > 0;
  }

  // ---------------------------------------------------------------------------
  // Management CRUD Methods (Frontend Integration)
  // ---------------------------------------------------------------------------

  /**
   * Get default flow ID configured for a store in business_settings.
   * 
   * @param {number} businessId 
   * @returns {Promise<number>}
   */
  async getDefaultFlowId(businessId) {
    const [rows] = await db.query(`
      SELECT default_flow_id FROM \`business_settings\` WHERE \`id\` = ? LIMIT 1
    `, [businessId]);

    return rows && rows.length > 0 && rows[0].default_flow_id ? Number(rows[0].default_flow_id) : 101;
  }

  /**
   * List all products for a business with their mapped IVR flow ID.
   * Uses SQL LEFT JOIN on product_flow_list and business_settings to resolve flow_id in a single query.
   * 
   * @param {number} businessId 
   * @returns {Promise<Array<Object>>}
   */
  async listProducts(businessId) {
    const [rows] = await db.query(`
      SELECT 
        p.id,
        p.business_id,
        p.external_product_id,
        p.sku,
        p.name,
        p.price,
        p.is_active,
        p.created_at,
        p.updated_at,
        COALESCE(pfl.flow_id, bs.default_flow_id) AS flow_id,
        COALESCE(pfl.call_mode, bs.call_mode, 'flow') AS call_mode
      FROM \`products\` p
      LEFT JOIN \`product_flow_list\` pfl ON p.id = pfl.product_id
      LEFT JOIN \`business_settings\` bs ON bs.id = p.business_id
      WHERE p.business_id = ? AND p.is_active = 1
      ORDER BY p.id DESC
    `, [businessId]);

    return rows;
  }

  /**
   * Find single product by internal DB ID with resolved flow_id via SQL JOIN.
   */
  async findProductById(businessId, id) {
    const [rows] = await db.query(`
      SELECT 
        p.id,
        p.business_id,
        p.external_product_id,
        p.sku,
        p.name,
        p.price,
        p.is_active,
        p.created_at,
        p.updated_at,
        COALESCE(pfl.flow_id, bs.default_flow_id) AS flow_id,
        COALESCE(pfl.call_mode, bs.call_mode, 'flow') AS call_mode
      FROM \`products\` p
      LEFT JOIN \`product_flow_list\` pfl ON p.id = pfl.product_id
      LEFT JOIN \`business_settings\` bs ON bs.id = p.business_id
      WHERE p.business_id = ? AND p.id = ?
      LIMIT 1
    `, [businessId, id]);

    return rows.length > 0 ? rows[0] : null;
  }

  /**
   * Atomically create a product and ALWAYS link its IVR flow in product_flow_list.
   * If flow_id is omitted, auto-selects business default flow.
   * Vendor identifier is strictly external_product_id (external_id).
   */
  async createProductWithFlow({ business_id, external_id, external_product_id, name, price, flow_id, is_active = 1 }) {
    const conn = await db.getConnection();
    try {
      await conn.beginTransaction();

      // Resolve target flow_id: if omitted, fetch store's default_flow_id
      let targetFlowId = flow_id ? Number(flow_id) : null;
      if (!targetFlowId) {
        const [bsRows] = await conn.query(`
          SELECT default_flow_id FROM \`business_settings\` WHERE \`id\` = ? LIMIT 1
        `, [business_id]);
        targetFlowId = bsRows && bsRows.length > 0 && bsRows[0].default_flow_id ? Number(bsRows[0].default_flow_id) : 101;
      }

      const extId = external_id || external_product_id || `PRD-${Date.now()}`;

      const [prodRes] = await conn.query(`
        INSERT INTO \`products\` (\`business_id\`, \`external_product_id\`, \`sku\`, \`name\`, \`price\`, \`is_active\`)
        VALUES (?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          \`name\` = VALUES(\`name\`),
          \`price\` = VALUES(\`price\`),
          \`sku\` = VALUES(\`sku\`),
          \`is_active\` = VALUES(\`is_active\`)
      `, [
        business_id,
        extId,
        extId, // Mirror external_id into sku column for db compatibility
        name,
        price || 0.00,
        is_active ? 1 : 0
      ]);

      let productId = prodRes.insertId;
      if (!productId) {
        const [existing] = await conn.query(`
          SELECT id FROM \`products\` WHERE \`business_id\` = ? AND \`external_product_id\` = ? LIMIT 1
        `, [business_id, extId]);
        if (existing.length > 0) productId = existing[0].id;
      }

      // ALWAYS put into product_flow_list with targetFlowId!
      if (productId) {
        await conn.query(`
          INSERT INTO \`product_flow_list\` (\`business_id\`, \`product_id\`, \`flow_id\`)
          VALUES (?, ?, ?)
          ON DUPLICATE KEY UPDATE \`flow_id\` = VALUES(\`flow_id\`)
        `, [business_id, productId, targetFlowId]);
      }

      await conn.commit();
      return productId;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Update an existing product.
   */
  async updateProduct(businessId, id, fields) {
    const allowed = ['external_product_id', 'sku', 'name', 'price', 'is_active'];
    const updates = [];
    const values = [];

    for (const key of allowed) {
      if (fields[key] !== undefined) {
        updates.push(`\`${key}\` = ?`);
        values.push(fields[key]);
      }
    }

    if (updates.length === 0) return false;

    values.push(businessId, id);
    const [result] = await db.query(`
      UPDATE \`products\` SET ${updates.join(', ')} WHERE \`business_id\` = ? AND \`id\` = ?
    `, values);

    return result.affectedRows > 0;
  }

  /**
   * Delete a product by internal ID.
   */
  async deleteProduct(businessId, id) {
    const [result] = await db.query(`
      DELETE FROM \`products\` WHERE \`business_id\` = ? AND \`id\` = ?
    `, [businessId, id]);

    return result.affectedRows > 0;
  }

  /**
   * Assign or update an IVR flow override for a specific product.
   */
  async assignProductFlow(businessId, productId, flowId, callMode = 'flow') {
    const mode = callMode === 'ai_agent' ? 'ai_agent' : 'flow';
    await db.query(`
      INSERT INTO \`product_flow_list\` (\`business_id\`, \`product_id\`, \`flow_id\`, \`call_mode\`)
      VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE \`flow_id\` = VALUES(\`flow_id\`), \`call_mode\` = VALUES(\`call_mode\`)
    `, [businessId, productId, flowId, mode]);

    return true;
  }

  /**
   * Remove flow override for a product.
   */
  async removeProductFlow(businessId, productId) {
    const [result] = await db.query(`
      DELETE FROM \`product_flow_list\` WHERE \`business_id\` = ? AND \`product_id\` = ?
    `, [businessId, productId]);

    return result.affectedRows > 0;
  }

  /**
   * Batch insert products and their assigned/default flows in an ACID transaction.
   * ALWAYS ensures every imported product has a record in product_flow_list.
   * 
   * @param {number} businessId 
   * @param {Array<Object>} productList 
   * @returns {Promise<Array<Object>>}
   */
  async batchImportProductsAndFlows(businessId, productList) {
    if (!productList || productList.length === 0) return [];

    const conn = await db.getConnection();
    const importedProducts = [];

    try {
      await conn.beginTransaction();

      // Ensure default flow ID is available inside transaction
      const [bsRows] = await conn.query(
        'SELECT default_flow_id FROM `business_settings` WHERE `id` = ? LIMIT 1',
        [businessId]
      );
      const defaultFlowId = bsRows && bsRows.length > 0 && bsRows[0].default_flow_id ? Number(bsRows[0].default_flow_id) : 101;

      for (const p of productList) {
        const extId = p.external_id || p.external_product_id || p.productId || null;
        const targetFlowId = p.flow_id ? Number(p.flow_id) : defaultFlowId;

        // 1. Insert or update product
        const [prodResult] = await conn.query(`
          INSERT INTO \`products\` (
            \`business_id\`, \`external_product_id\`, \`sku\`, \`name\`, \`price\`, \`is_active\`
          ) VALUES (?, ?, ?, ?, ?, 1)
          ON DUPLICATE KEY UPDATE 
            \`name\` = VALUES(\`name\`),
            \`price\` = VALUES(\`price\`),
            \`sku\` = VALUES(\`sku\`),
            \`is_active\` = 1
        `, [
          businessId,
          extId,
          extId, // Mirror external_id for database column compatibility
          p.name,
          p.price || 0.00
        ]);

        let productId = prodResult.insertId;
        if (!productId) {
          const [existing] = await conn.query(`
            SELECT id FROM \`products\` 
            WHERE \`business_id\` = ? AND \`external_product_id\` = ?
            LIMIT 1
          `, [businessId, extId]);
          if (existing.length > 0) productId = existing[0].id;
        }

        // 2. ALWAYS map flow in product_flow_list with targetFlowId!
        if (productId) {
          await conn.query(`
            INSERT INTO \`product_flow_list\` (\`business_id\`, \`product_id\`, \`flow_id\`)
            VALUES (?, ?, ?)
            ON DUPLICATE KEY UPDATE \`flow_id\` = VALUES(\`flow_id\`)
          `, [businessId, productId, targetFlowId]);
        }

        importedProducts.push({
          id: productId,
          external_product_id: extId,
          name: p.name,
          price: p.price,
          flow_id: targetFlowId
        });
      }

      await conn.commit();
      return importedProducts;
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = new ProductRepository();
