'use strict';

/**
 * Audio Assets Routes
 * REST API for uploading, managing, and streaming IVR audio prompts & hold music.
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');
const { Readable, pipeline } = require('stream');
const audioService = require('./service');
const { authenticate, requireBusinessContext } = require('../auth/middleware');
const { sanitizeId } = require('../utils/validation');
const { envInt } = require('../config/env');

const AUDIO_MAX_FILE_SIZE_BYTES = envInt('AUDIO_MAX_FILE_SIZE_BYTES', 50 * 1024 * 1024, { min: 1024 });

// In-memory Multer storage for audio files (backend converts/downsamples to 8kHz mono WAV)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AUDIO_MAX_FILE_SIZE_BYTES }
});

// Apply JWT authentication and active business context to ALL audio endpoints including /:id/stream
router.use(authenticate, requireBusinessContext);

// GET /api/v1/audio/:id/stream - Authenticated streaming endpoint
router.get('/:id/stream', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Audio ID must be a positive integer.' });
    }
    const token = req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const streamRes = await audioService.getAudioStream(id, token, req.externalBusinessId || req.businessId, req.headers.range);

    if (streamRes && streamRes.ok && streamRes.body) {
      const contentType = streamRes.headers.get('content-type') || 'audio/wav';
      const contentLength = streamRes.headers.get('content-length');
      const contentRange = streamRes.headers.get('content-range');
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (contentLength) res.setHeader('Content-Length', contentLength);
      if (contentRange) res.setHeader('Content-Range', contentRange);
      res.status(streamRes.status === 206 ? 206 : 200);

      const nodeStream = Readable.fromWeb(streamRes.body);
      return pipeline(nodeStream, res, (pipeErr) => {
        if (pipeErr && !res.headersSent) {
          res.status(502).json({ success: false, error: 'AUDIO_STREAM_FAILED', message: 'Audio stream interrupted.' });
        } else if (pipeErr) {
          res.destroy();
        }
      });
    }

    if (streamRes && streamRes.status && streamRes.status !== 404) {
      return res.status(streamRes.status).json({
        success: false,
        error: 'AUDIO_UPSTREAM_ERROR',
        message: `Main Engine returned HTTP ${streamRes.status} for audio stream #${id}.`
      });
    }

    if (process.env.NODE_ENV !== 'production' && process.env.ALLOW_OFFLINE_AUDIO_FALLBACK === 'true') {
      const silenceWav = Buffer.from([
        0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
        0x66, 0x6d, 0x74, 0x20, 0x10, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00,
        0x40, 0x1f, 0x00, 0x00, 0x80, 0x3e, 0x00, 0x00, 0x02, 0x00, 0x10, 0x00,
        0x64, 0x61, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00
      ]);

      res.setHeader('Content-Type', 'audio/wav');
      res.setHeader('Content-Length', silenceWav.length);
      return res.status(200).send(silenceWav);
    }

    return res.status(404).json({
      success: false,
      error: 'AUDIO_NOT_FOUND',
      message: `Audio stream #${id} unavailable.`
    });

  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'AUDIO_STREAM_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/audio - List audio assets
router.get('/', async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const data = await audioService.listAudioAssets(req.externalBusinessId || req.businessId, token);
    return res.status(200).json(data);
  } catch (err) {
    return res.status(err.status || 500).json({
      success: false,
      error: 'AUDIO_FETCH_FAILED',
      message: err.message
    });
  }
});

// POST /api/v1/audio/upload - Upload audio file
router.post('/upload', upload.single('file'), async (req, res) => {
  try {
    const token = req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await audioService.uploadAudioAsset(
      req.externalBusinessId || req.businessId,
      req.file,
      req.body,
      token,
      req.user
    );
    return res.status(201).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AUDIO_UPLOAD_FAILED',
      message: err.message
    });
  }
});

// GET /api/v1/audio/:id - Get audio asset metadata
router.get('/:id', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Audio ID must be a positive integer.' });
    }
    const token = req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const asset = await audioService.getAudioAsset(id, token, req.externalBusinessId || req.businessId);
    return res.status(200).json(asset);
  } catch (err) {
    return res.status(err.status || 404).json({
      success: false,
      error: 'AUDIO_NOT_FOUND',
      message: err.message
    });
  }
});

// DELETE /api/v1/audio/:id - Delete audio asset
router.delete('/:id', async (req, res) => {
  try {
    const id = sanitizeId(req.params.id);
    if (!id) {
      return res.status(400).json({ success: false, error: 'INVALID_ID', message: 'Audio ID must be a positive integer.' });
    }
    const token = req.token || req.headers['authorization']?.replace(/^Bearer\s+/i, '');
    const result = await audioService.deleteAudioAsset(id, token, req.user, req.externalBusinessId || req.businessId);
    return res.status(200).json(result);
  } catch (err) {
    return res.status(err.status || 400).json({
      success: false,
      error: 'AUDIO_DELETION_FAILED',
      message: err.message
    });
  }
});

module.exports = router;
