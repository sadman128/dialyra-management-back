'use strict';

/**
 * Business Event Webhooks Service
 * 
 * Proxies outbound event webhook subscriptions to the Dialyra Main Engine (v2).
 * Follows Uncle Bob's Single Responsibility Principle (SRP) by delegating
 * network communication to BusinessWebhookRepository while handling
 * local business rules, secret rotation, logging, and dev fallback storage.
 */

const businessWebhookRepository = require('./repository');
const logService = require('../log/service');
const crypto = require('crypto');
const { assertPublicWebhookTarget } = require('../utils/urlSecurity');
const { pickAllowed, sanitizeId } = require('../utils/validation');

const ALLOWED_CREATE_FIELDS = ['name', 'url', 'event_types', 'events', 'timeout_seconds', 'secret', 'status'];
const ALLOWED_UPDATE_FIELDS = ['name', 'url', 'event_types', 'events', 'timeout_seconds', 'status', 'rotate_secret'];

// In-memory fallback subscriptions for resilient local dev
const devSubscriptions = new Map();
let nextSubId = 101;

// Seed one sample dev subscription
devSubscriptions.set(1, {
  id: 1,
  business_id: 1,
  name: 'Default CRM Webhook',
  url: 'https://webhook.site/dialyra-sample',
  event_types: ['call.completed', 'call.failed', 'dtmf.received'],
  status: 'active',
  timeout_seconds: 5,
  secret_configured: true,
  last_delivery_at: null,
  last_success_at: null,
  last_failure_at: null,
  last_error: null,
  created_by_user_id: 1,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString()
});

class BusinessWebhookService {
  _requireBusinessId(businessId) {
    const id = sanitizeId(businessId);
    if (!id) {
      const err = new Error('Valid business context is required.');
      err.status = 403;
      throw err;
    }
    return id;
  }

  _allowOfflineFallback(err) {
    return process.env.NODE_ENV !== 'production' && !err?.status;
  }

  /**
   * List webhook subscriptions for a business.
   */
  async listWebhooks(token, businessId) {
    const bizId = this._requireBusinessId(businessId);
    try {
      return await businessWebhookRepository.fetchWebhooks(token, bizId);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      await logService.logCaution(`Main Engine listWebhooks offline (${err.message}). Serving dev subscriptions.`, {
        business_id: bizId
      });

      const items = Array.from(devSubscriptions.values())
        .filter(s => s.business_id === bizId)
        .map(({ secret, ...safe }) => safe);
      return {
        items,
        supported_event_types: [
          'call.completed',
          'call.failed',
          'call.initiated',
          'dtmf.received',
          'transfer.connected',
          'transfer.failed'
        ]
      };
    }
  }

  /**
   * Create a new webhook subscription.
   */
  async createWebhook(token, payload = {}, user, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const cleanPayload = pickAllowed(payload, ALLOWED_CREATE_FIELDS);
    if (!cleanPayload.event_types && Array.isArray(cleanPayload.events)) {
      cleanPayload.event_types = cleanPayload.events;
      delete cleanPayload.events;
    }
    const parsedUrl = await assertPublicWebhookTarget(cleanPayload.url);
    cleanPayload.url = parsedUrl.toString();

    try {
      return await businessWebhookRepository.createWebhook(token, {
        ...cleanPayload,
        business_id: bizId
      });
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      await logService.logCaution(`Main Engine createWebhook offline (${err.message}). Storing in local dev store.`, {
        business_id: bizId,
        context: { name: cleanPayload.name, url: cleanPayload.url }
      });

      const newId = nextSubId++;
      const generatedSecret = cleanPayload.secret || crypto.randomBytes(24).toString('hex');
      const item = {
        id: newId,
        business_id: bizId,
        name: cleanPayload.name || 'Custom Webhook',
        url: cleanPayload.url,
        event_types: Array.isArray(cleanPayload.event_types) ? cleanPayload.event_types : ['call.completed'],
        status: cleanPayload.status === 'paused' ? 'paused' : 'active',
        timeout_seconds: Math.min(30, Math.max(1, Number(cleanPayload.timeout_seconds) || 5)),
        secret_configured: true,
        secret: generatedSecret,
        secret_returned_once: true,
        last_delivery_at: null,
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        created_by_user_id: user?.id || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      devSubscriptions.set(newId, item);
      return item;
    }
  }

  /**
   * Get single webhook subscription.
   */
  async getWebhook(token, id, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    try {
      const remote = await businessWebhookRepository.fetchWebhookById(token, subId);
      if (remote && remote.business_id !== undefined && Number(remote.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      return remote;
    } catch (err) {
      if (err.status || !this._allowOfflineFallback(err)) throw err;
      const sub = devSubscriptions.get(subId);
      if (sub && Number(sub.business_id) === bizId) {
        const { secret, ...safeSub } = sub;
        return safeSub;
      }
      const error = new Error(`Webhook subscription #${subId} not found.`);
      error.status = 404;
      throw error;
    }
  }

  /**
   * Update a webhook subscription.
   */
  async updateWebhook(token, id, payload = {}, user, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    await this.getWebhook(token, subId, bizId);
    const cleanPayload = pickAllowed(payload, ALLOWED_UPDATE_FIELDS);
    if (cleanPayload.url !== undefined) {
      cleanPayload.url = (await assertPublicWebhookTarget(cleanPayload.url)).toString();
    }
    if (!cleanPayload.event_types && Array.isArray(cleanPayload.events)) {
      cleanPayload.event_types = cleanPayload.events;
      delete cleanPayload.events;
    }

    try {
      return await businessWebhookRepository.updateWebhook(token, subId, cleanPayload);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }

      const updated = {
        ...existing,
        ...cleanPayload,
        id: existing.id,
        business_id: existing.business_id,
        updated_at: new Date().toISOString()
      };

      if (cleanPayload.rotate_secret) {
        updated.secret = crypto.randomBytes(24).toString('hex');
        updated.secret_returned_once = true;
      }

      devSubscriptions.set(subId, updated);
      const { secret, ...safeUpdated } = updated;
      return safeUpdated;
    }
  }

  /**
   * Delete / disable a webhook subscription.
   */
  async deleteWebhook(token, id, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    await this.getWebhook(token, subId, bizId);
    try {
      return await businessWebhookRepository.deleteWebhook(token, subId);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      existing.status = 'disabled';
      existing.updated_at = new Date().toISOString();
      return { message: 'Webhook subscription disabled', id: subId };
    }
  }

  /**
   * Pause a webhook subscription.
   */
  async pauseWebhook(token, id, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    await this.getWebhook(token, subId, bizId);
    try {
      return await businessWebhookRepository.pauseWebhook(token, subId);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      existing.status = 'paused';
      return { message: 'Webhook subscription paused', id: subId, status: 'paused' };
    }
  }

  /**
   * Resume a webhook subscription.
   */
  async resumeWebhook(token, id, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    await this.getWebhook(token, subId, bizId);
    try {
      return await businessWebhookRepository.resumeWebhook(token, subId);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      existing.status = 'active';
      return { message: 'Webhook subscription resumed', id: subId, status: 'active' };
    }
  }

  /**
   * Test a webhook delivery with a sample event.
   */
  async testWebhook(token, id, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    await this.getWebhook(token, subId, bizId);
    try {
      return await businessWebhookRepository.testWebhook(token, subId);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      return {
        status: 'queued',
        subscription_id: subId,
        enqueued: 1,
        event_type: 'call.completed',
        simulated: true
      };
    }
  }

  /**
   * Get deliveries history for a webhook.
   */
  async getDeliveries(token, id, businessId) {
    const bizId = this._requireBusinessId(businessId);
    const subId = Number(id);
    await this.getWebhook(token, subId, bizId);
    try {
      return await businessWebhookRepository.fetchDeliveries(token, subId);
    } catch (err) {
      if (!this._allowOfflineFallback(err)) throw err;
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== bizId) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      return {
        items: [
          {
            id: 1,
            subscription_id: subId,
            event_type: 'call.completed',
            status: 'success',
            status_code: 200,
            attempt_count: 1,
            response_body: '{"ok": true}',
            delivered_at: new Date(Date.now() - 3600000).toISOString()
          }
        ]
      };
    }
  }
}

module.exports = new BusinessWebhookService();
