/**
 * E2E encryption via Web Crypto API.
 *
 * Uses AES-256-GCM with a randomly generated key.
 * Key is exchanged over the RTCDataChannel (which is already DTLS-encrypted),
 * so the signaling server never sees it.
 *
 * Flow:
 *   1. Sender generates a random 256-bit AES key
 *   2. Sender exports it as JWK and sends over data channel
 *   3. Receiver imports the JWK
 *   4. Both sides use the same key for encrypt/decrypt
 *   5. Each chunk gets a unique 12-byte IV (prepended to ciphertext)
 */

const ALGO = 'AES-GCM';
const KEY_LENGTH = 256;
const IV_LENGTH = 12; // bytes
const TAG_LENGTH = 16; // bytes, appended by AES-GCM

/** Bytes encryptChunk adds on top of header and plaintext. */
export const FRAME_OVERHEAD = IV_LENGTH + TAG_LENGTH;

/** Generate a random AES-256-GCM key. */
export async function generateKey() {
  return crypto.subtle.generateKey(
    { name: ALGO, length: KEY_LENGTH },
    true, // extractable — needed to export
    ['encrypt', 'decrypt'],
  );
}

/** Export a CryptoKey to a JWK object for transmission. */
export async function exportKey(key) {
  return crypto.subtle.exportKey('jwk', key);
}

/** Import a JWK object back into a CryptoKey. */
export async function importKey(jwk) {
  return crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: ALGO, length: KEY_LENGTH },
    false,
    ['encrypt', 'decrypt'],
  );
}

/**
 * Encrypt a chunk (Uint8Array).
 * Returns ArrayBuffer with format: [header][12-byte IV][ciphertext]
 * The header is sent in the clear but authenticated, so it can't be altered.
 */
export async function encryptChunk(key, header, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const ciphertext = await crypto.subtle.encrypt(
    { name: ALGO, iv, additionalData: header },
    key,
    plaintext,
  );

  const result = new Uint8Array(header.byteLength + IV_LENGTH + ciphertext.byteLength);
  result.set(header, 0);
  result.set(iv, header.byteLength);
  result.set(new Uint8Array(ciphertext), header.byteLength + IV_LENGTH);
  return result.buffer;
}

/**
 * Decrypt a message produced by encryptChunk.
 * Returns the original plaintext ArrayBuffer.
 */
export async function decryptChunk(key, data, headerLength) {
  return crypto.subtle.decrypt(
    {
      name: ALGO,
      iv: new Uint8Array(data, headerLength, IV_LENGTH),
      additionalData: new Uint8Array(data, 0, headerLength),
    },
    key,
    new Uint8Array(data, headerLength + IV_LENGTH),
  );
}
