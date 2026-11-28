const axios = require('axios');
const crypto = require('crypto');
const {
  getMediaKeys,
  getUrlFromDirectPath,
  DEFAULT_ORIGIN,
} = require('@whiskeysockets/baileys');

const TRANSIENT_ERROR_CODES = new Set([
  'EHOSTUNREACH',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'ENETUNREACH',
  'EPIPE',
]);

function isTransientDownloadError(err) {
  if (!err) return false;
  if (TRANSIENT_ERROR_CODES.has(err.code) || TRANSIENT_ERROR_CODES.has(err.cause?.code)) {
    return true;
  }
  if (Array.isArray(err.errors) && err.errors.some((inner) => isTransientDownloadError(inner))) {
    return true;
  }
  const status = err.response?.status;
  if (status && (status >= 500 || status === 408 || status === 429)) {
    return true;
  }
  return /terminated|socket hang up|timeout|network/i.test(err.message || '');
}

function resolveDownloadUrl(docMessage) {
  let fallbackHost;
  if (docMessage?.url) {
    try {
      fallbackHost = new URL(docMessage.url).host;
    } catch {
      fallbackHost = undefined;
    }
  }
  if (docMessage?.directPath) {
    return getUrlFromDirectPath(docMessage.directPath, fallbackHost);
  }
  return docMessage?.url || null;
}

/**
 * Decrypts a WhatsApp encrypted media buffer (AES-256-CBC + trailing 10-byte HMAC-SHA256 MAC).
 */
async function decryptMediaBuffer(encrypted, mediaKey, mediaType = 'document') {
  if (!Buffer.isBuffer(encrypted) || encrypted.length < 26) {
    throw new Error(`Invalid encrypted media payload (length=${encrypted?.length || 0})`);
  }

  const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, mediaType);
  const ciphertext = encrypted.subarray(0, encrypted.length - 10);
  const actualMac = encrypted.subarray(encrypted.length - 10);

  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error(`Encrypted payload ciphertext length (${ciphertext.length}) is not aligned to AES block size`);
  }

  const expectedMac = crypto
    .createHmac('sha256', macKey)
    .update(iv)
    .update(ciphertext)
    .digest()
    .subarray(0, 10);

  if (!crypto.timingSafeEqual(expectedMac, actualMac)) {
    throw new Error('Encrypted media MAC verification failed (incomplete or corrupted download)');
  }

  const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Safely downloads and decrypts a WhatsApp document/media buffer via HTTP/1.1 with retries,
 * avoiding Baileys' `fetched.pipe(output)` unhandled Readable stream error crash on network drops.
 */
async function downloadDocumentBuffer(
  docMessage,
  { mediaType = 'document', maxBytes = 25 * 1024 * 1024, maxAttempts = 3, timeoutMs = 60000 } = {}
) {
  const downloadUrl = resolveDownloadUrl(docMessage);
  if (!downloadUrl) {
    throw new Error('No valid media URL or directPath present in message');
  }
  if (!docMessage?.mediaKey) {
    throw new Error('Missing mediaKey on document message');
  }

  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await axios.get(downloadUrl, {
        responseType: 'arraybuffer',
        timeout: timeoutMs,
        maxContentLength: maxBytes + 1024,
        maxBodyLength: maxBytes + 1024,
        headers: { Origin: DEFAULT_ORIGIN },
      });

      const encrypted = Buffer.from(response.data);
      return await decryptMediaBuffer(encrypted, docMessage.mediaKey, mediaType);
    } catch (err) {
      lastErr = err;
      const shouldRetry = attempt < maxAttempts && isTransientDownloadError(err);
      console.warn(
        `[mediaDownload] Attempt ${attempt}/${maxAttempts} failed (${err.code || err.response?.status || err.message})${shouldRetry ? ' — retrying...' : ''}`
      );
      if (!shouldRetry) break;
      await new Promise((r) => setTimeout(r, attempt * 1500));
    }
  }

  throw lastErr;
}

module.exports = {
  downloadDocumentBuffer,
  decryptMediaBuffer,
  resolveDownloadUrl,
  isTransientDownloadError,
};
