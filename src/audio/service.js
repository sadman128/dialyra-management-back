'use strict';

/**
 * Audio Assets Service
 * Proxies audio prompt management, multipart upload, and binary streaming to Dialyra Main Engine (v2).
 * Delegates external network operations to AudioRepository.
 */

const path = require('path');
const audioRepository = require('./repository');
const logService = require('../log/service');

const ALLOWED_AUDIO_EXTS = new Set(['.wav', '.mp3', '.ogg', '.m4a', '.webm']);
const ALLOWED_AUDIO_MIMES = new Set([
  'audio/wav', 'audio/x-wav', 'audio/wave',
  'audio/mpeg', 'audio/mp3', 'audio/ogg',
  'audio/mp4', 'audio/m4a', 'audio/x-m4a', 'audio/webm'
]);

function hasValidAudioSignature(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;
  // WAV: "RIFF....WAVE"
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return true;
  // MP3: "ID3" tag or MPEG audio frame sync (0xFF 0xE0)
  if (buf.toString('ascii', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) return true;
  // OGG: "OggS"
  if (buf.toString('ascii', 0, 4) === 'OggS') return true;
  // M4A / MP4: "ftyp" box
  if (buf.length >= 8 && buf.toString('ascii', 4, 8) === 'ftyp') return true;
  // WebM / EBML: 0x1A 0x45 0xDF 0xA3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  return false;
}

const devAudioAssets = new Map([
  [1, {
    id: 1,
    uuid: 'aud-001',
    business_id: 1,
    name: 'Order Confirmation Greeting',
    slug: 'order-confirmation-greeting',
    type: 'upload',
    category: 'ivr_prompt',
    file_name: 'order_confirm_bn.wav',
    duration: 14.5,
    format: 'wav',
    file_size: 232000,
    status: 'ready',
    created_at: new Date().toISOString()
  }],
  [2, {
    id: 2,
    uuid: 'aud-002',
    business_id: 1,
    name: 'Support Queue Hold Music',
    slug: 'support-queue-hold-music',
    type: 'upload',
    category: 'hold_music',
    file_name: 'hold_music_ambient.mp3',
    duration: 45.0,
    format: 'mp3',
    file_size: 720000,
    status: 'ready',
    created_at: new Date().toISOString()
  }],
  [3, {
    id: 3,
    uuid: 'aud-003',
    business_id: 1,
    name: 'Order Cancellation Acknowledgment',
    slug: 'order-cancellation-ack',
    type: 'upload',
    category: 'ivr_prompt',
    file_name: 'cancel_ack.wav',
    duration: 8.2,
    format: 'wav',
    file_size: 131200,
    status: 'ready',
    created_at: new Date().toISOString()
  }]
]);

class AudioService {
  /**
   * List all audio assets for the active business.
   */
  async listAudioAssets(businessId, token) {
    const remote = await audioRepository.fetchAudioAssets(businessId, token);
    if (remote && Array.isArray(remote.items)) {
      return remote;
    }

    // Dev fallback when Main Engine is disconnected
    return {
      items: Array.from(devAudioAssets.values()).filter(a => Number(a.business_id) === Number(businessId))
    };
  }

  /**
   * Get single audio asset by ID.
   */
  async getAudioAsset(id, token, businessId) {
    const remote = await audioRepository.fetchAudioAssetById(id, token);
    if (remote) {
      if (businessId && remote.business_id !== undefined && Number(remote.business_id) !== Number(businessId)) {
        const err = new Error(`Audio asset #${id} not found.`);
        err.status = 404;
        throw err;
      }
      return remote;
    }

    const found = devAudioAssets.get(Number(id)) || Array.from(devAudioAssets.values()).find(a => String(a.id) === String(id));
    if (!found || (businessId && Number(found.business_id) !== Number(businessId))) {
      const err = new Error(`Audio asset #${id} not found.`);
      err.status = 404;
      throw err;
    }
    return found;
  }

  /**
   * Upload audio asset to Main Engine via multipart form-data.
   */
  async uploadAudioAsset(businessId, file, fields = {}, token, actor = {}) {
    if (!file) {
      const err = new Error('Audio file is required for upload.');
      err.status = 400;
      throw err;
    }

    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (!ALLOWED_AUDIO_EXTS.has(ext) || (mime && !ALLOWED_AUDIO_MIMES.has(mime)) || !hasValidAudioSignature(file.buffer)) {
      const err = new Error('Invalid or unsupported audio file. Allowed formats: WAV, MP3, OGG, M4A, WEBM.');
      err.status = 415;
      throw err;
    }

    const category = fields.category || 'ivr_prompt';
    const validCategories = ['ivr_prompt', 'hold_music', 'campaign_audio', 'voicemail'];
    if (!validCategories.includes(category)) {
      const err = new Error(`Invalid audio category '${category}'. Valid: ${validCategories.join(', ')}`);
      err.status = 400;
      throw err;
    }

    // Build Node native FormData
    const formData = new FormData();
    formData.append('business_id', String(businessId));
    formData.append('category', category);
    formData.append('name', fields.name || file.originalname);
    formData.append('type', fields.type || 'upload');

    // Create a Blob from the file buffer
    const blob = new Blob([file.buffer], { type: file.mimetype || 'audio/wav' });
    formData.append('file', blob, file.originalname);

    const remote = await audioRepository.uploadAudioAsset(formData, token);

    const result = remote || {
      id: Date.now(),
      business_id: businessId,
      name: fields.name || file.originalname,
      category,
      file_name: file.originalname,
      duration: 15.0,
      format: file.originalname.split('.').pop() || 'wav',
      file_size: file.size,
      status: 'ready',
      created_at: new Date().toISOString()
    };

    devAudioAssets.set(result.id, result);

    await logService.logSuccess(`Audio asset '${result.name}' (${category}, ${file.size} bytes) uploaded for business #${businessId} by ${actor.email || 'vendor'}.`, {
      business_id: businessId,
      context: { audio_id: result.id, name: result.name, size: file.size }
    });

    return result;
  }

  /**
   * Delete audio asset from Main Engine.
   */
  async deleteAudioAsset(id, token, actor = {}, businessId = null) {
    const existing = devAudioAssets.get(Number(id));
    if (existing && businessId && Number(existing.business_id) !== Number(businessId)) {
      const err = new Error(`Audio asset #${id} not found.`);
      err.status = 404;
      throw err;
    }
    const remote = await audioRepository.deleteAudioAsset(id, token);

    devAudioAssets.delete(Number(id));

    await logService.logSuccess(`Audio asset #${id} deleted by ${actor.email || 'vendor'}.`, {
      context: { audio_id: id }
    });

    return remote || { success: true, message: 'Audio asset deleted successfully.', id };
  }

  /**
   * Fetch audio stream for inline browser playback.
   */
  async getAudioStream(id, token) {
    return audioRepository.fetchAudioStream(id, token);
  }
}

module.exports = new AudioService();
