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
const { validateSafeWebhookUrl } = require('../utils/urlSecurity');
const { pickAllowed } = require('../utils/validation');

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
  /**
   * List webhook subscriptions for a business.
   */
  async listWebhooks(token, businessId = 1) {
    try {
      return await businessWebhookRepository.fetchWebhooks(token, businessId);
    } catch (err) {
      await logService.logCaution(`Main Engine listWebhooks offline (${err.message}). Serving dev subscriptions.`, {
        business_id: businessId
      });

      const items = Array.from(devSubscriptions.values()).filter(s => s.business_id === Number(businessId));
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
  async createWebhook(token, payload = {}, user, businessId = 1) {
    const cleanPayload = pickAllowed(payload, ALLOWED_CREATE_FIELDS);
    if (!cleanPayload.event_types && Array.isArray(cleanPayload.events)) {
      cleanPayload.event_types = cleanPayload.events;
      delete cleanPayload.events;
    }
    const parsedUrl = validateSafeWebhookUrl(cleanPayload.url);
    cleanPayload.url = parsedUrl.toString();

    try {
      return await businessWebhookRepository.createWebhook(token, {
        ...cleanPayload,
        business_id: Number(businessId)
      });
    } catch (err) {
      if (err.status && err.status < 500 && err.status !== 404) throw err;
      await logService.logCaution(`Main Engine createWebhook offline (${err.message}). Storing in local dev store.`, {
        business_id: businessId,
        context: { name: cleanPayload.name, url: cleanPayload.url }
      });

      const newId = nextSubId++;
      const generatedSecret = cleanPayload.secret || crypto.randomBytes(24).toString('hex');
      const item = {
        id: newId,
        business_id: Number(businessId),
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
        created_by_user_id: user?.id || 1,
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
  async getWebhook(token, id, businessId = 1) {
    const subId = Number(id);
    try {
      const remote = await businessWebhookRepository.fetchWebhookById(token, subId);
      if (remote && remote.business_id !== undefined && Number(remote.business_id) !== Number(businessId)) {
        const error = new Error(`Webhook subscription #${subId} not found.`);
        error.status = 404;
        throw error;
      }
      return remote;
    } catch (err) {
      if (err.status === 404 && !err.message.includes('MOCK_NOT_FOUND')) throw err;
      const sub = devSubscriptions.get(subId);
      if (sub && Number(sub.business_id) === Number(businessId)) {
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
  async updateWebhook(token, id, payload = {}, user, businessId = 1) {
    const subId = Number(id);
    const cleanPayload = pickAllowed(payload, ALLOWED_UPDATE_FIELDS);
    if (cleanPayload.url !== undefined) {
      cleanPayload.url = validateSafeWebhookUrl(cleanPayload.url).toString();
    }
    if (!cleanPayload.event_types && Array.isArray(cleanPayload.events)) {
      cleanPayload.event_types = cleanPayload.events;
      delete cleanPayload.events;
    }

    try {
      return await businessWebhookRepository.updateWebhook(token, subId, cleanPayload);
    } catch (err) {
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== Number(businessId)) {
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
  async deleteWebhook(token, id, businessId = 1) {
    const subId = Number(id);
    try {
      return await businessWebhookRepository.deleteWebhook(token, subId);
    } catch (err) {
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== Number(businessId)) {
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
  async pauseWebhook(token, id, businessId = 1) {
    const subId = Number(id);
    try {
      return await businessWebhookRepository.pauseWebhook(token, subId);
    } catch (err) {
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== Number(businessId)) {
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
  async resumeWebhook(token, id, businessId = 1) {
    const subId = Number(id);
    try {
      return await businessWebhookRepository.resumeWebhook(token, subId);
    } catch (err) {
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== Number(businessId)) {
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
  async testWebhook(token, id, businessId = 1) {
    const subId = Number(id);
    try {
      return await businessWebhookRepository.testWebhook(token, subId);
    } catch (err) {
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== Number(businessId)) {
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
  async getDeliveries(token, id, businessId = 1) {
    const subId = Number(id);
    try {
      return await businessWebhookRepository.fetchDeliveries(token, subId);
    } catch (err) {
      const existing = devSubscriptions.get(subId);
      if (!existing || Number(existing.business_id) !== Number(businessId)) {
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
