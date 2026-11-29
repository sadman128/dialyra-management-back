'use strict';

/**
 * Audio Assets Repository
 * 
 * Handles all external network communication with Dialyra Main Engine API v2 for audio prompts.
 * Invariant: Main Engine stores the audio assets metadata and binary streams.
 */

const { safeParseJsonResponse } = require('../utils/engineClient');
const MAIN_ENGINE_URL = process.env.MAIN_ENGINE_URL || process.env.DIALYRA_API_BASE_URL?.replace(/\/api\/v3$/, '') || 'http://127.0.0.1:5001';
const MAIN_ENGINE_TOKEN = process.env.MAIN_ENGINE_ACCESS_TOKEN || process.env.DIALYRA_ACCESS_TOKEN || '';

class AudioRepository {
  /**
   * Helper to make HTTP requests to the Main Engine.
   */
  async _request(path, options = {}) {
    const url = `${MAIN_ENGINE_URL}${path}`;
    const headers = {
      ...(options.isMultipart ? {} : { 'Content-Type': 'application/json' }),
      ...(options.token ? { 'Authorization': `Bearer ${options.token}` } : (MAIN_ENGINE_TOKEN ? { 'Authorization': `Bearer ${MAIN_ENGINE_TOKEN}` } : {})),
      ...(options.headers || {})
    };

    try {
      const res = await fetch(url, {
        method: options.method || 'GET',
        headers,
        body: options.isMultipart ? options.body : (options.body ? JSON.stringify(options.body) : undefined)
      });

      if (options.isStream) {
        return res;
      }

      const data = await safeParseJsonResponse(res);

      if (!res.ok) {
        const errorMsg = data && (data.message || data.error) ? (data.message || data.error) : `HTTP ${res.status}`;
        const error = new Error(`Main Engine error: ${errorMsg}`);
        error.status = res.status;
        error.data = data;
        throw error;
      }

      return data;
    } catch (err) {
      if (err.status) throw err;
      if (err.message && (err.message.includes('fetch failed') || err.message.includes('ECONNREFUSED'))) {
        return null;
      }
      throw err;
    }
  }

  /**
   * Fetch all audio assets for business.
   * Proxies to GET /api/v2/audio-assets?business_id=...
   */
  async fetchAudioAssets(businessId, token) {
    return this._request(`/api/v2/audio-assets?business_id=${businessId}&include_deleted=false`, { token });
  }

  /**
   * Fetch single audio asset by ID.
   * Proxies to GET /api/v2/audio-assets/:id.
   */
  async fetchAudioAssetById(id, token) {
    return this._request(`/api/v2/audio-assets/${id}`, { token });
  }

  /**
   * Upload audio asset to Main Engine via multipart form-data.
   * Proxies to POST /api/v2/audio-assets/upload.
   */
  async uploadAudioAsset(formData, token) {
    return this._request('/api/v2/audio-assets/upload', {
      method: 'POST',
      body: formData,
      isMultipart: true,
      token
    });
  }

  /**
   * Delete audio asset from Main Engine.
   * Proxies to DELETE /api/v2/audio-assets/:id.
   */
  async deleteAudioAsset(id, token) {
    return this._request(`/api/v2/audio-assets/${id}`, {
      method: 'DELETE',
      token
    });
  }

  /**
   * Fetch audio stream for inline playback.
   * Proxies to GET /api/v2/audio-assets/:id/stream.
   */
  async fetchAudioStream(id, token) {
    return this._request(`/api/v2/audio-assets/${id}/stream`, {
      isStream: true,
      token
    });
  }
}

module.exports = new AudioRepository();
