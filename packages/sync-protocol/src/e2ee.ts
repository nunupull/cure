/**
 * Optional zero-knowledge client-side E2EE helpers built solely on WebCrypto (zero native deps).
 *
 * Cure sync remains plaintext (`encryptionMode: 'none'`) by default. When a user opts in to E2EE,
 * their passphrase and salt never leave the client:
 *   PBKDF2-SHA256 (600,000 iter) -> HKDF-SHA256 -> { encKey (AES-256-GCM), macKey (HMAC-SHA256) }
 */

export interface DerivedVaultKeys {
  encKey: CryptoKey;
  macKey: CryptoKey;
  keyId: string;
}

export interface EncryptedPayload {
  nonce: string; // base64 (12 bytes)
  ciphertext: string; // base64
}

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

export function generateSaltBase64(): string {
  const salt = new Uint8Array(16);
  globalThis.crypto.getRandomValues(salt);
  return bytesToBase64(salt);
}

export async function deriveVaultKeys(
  passphrase: string,
  saltBase64: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<DerivedVaultKeys> {
  if (!passphrase || passphrase.length < 1) {
    throw new Error('加密口令不能为空');
  }
  const subtle = globalThis.crypto.subtle;
  const salt = base64ToBytes(saltBase64);
  if (salt.byteLength < 8) {
    throw new Error('无效的加密盐值');
  }

  const encoder = new TextEncoder();
  const baseKey = await subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const masterBits = await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
    baseKey,
    256
  );

  const hkdfKey = await subtle.importKey('raw', masterBits, 'HKDF', false, ['deriveKey']);

  const [encKey, macKey, saltDigest] = await Promise.all([
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('cure-e2ee-v1-enc') },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    ),
    subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('cure-e2ee-v1-mac') },
      hkdfKey,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify']
    ),
    subtle.digest('SHA-256', salt)
  ]);

  const keyId = bytesToHex(new Uint8Array(saltDigest)).slice(0, 16);
  return { encKey, macKey, keyId };
}

export async function encryptPayload(
  encKey: CryptoKey,
  plaintextBytes: Uint8Array
): Promise<EncryptedPayload> {
  const nonce = new Uint8Array(12);
  globalThis.crypto.getRandomValues(nonce);
  const cipherBuf = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce },
    encKey,
    toOwnedBytes(plaintextBytes)
  );
  return {
    nonce: bytesToBase64(nonce),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf))
  };
}

export async function decryptPayload(
  encKey: CryptoKey,
  nonceBase64: string,
  ciphertextBase64: string
): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = base64ToBytes(nonceBase64);
  if (nonce.byteLength !== 12) {
    throw new Error('无效的 AES-GCM nonce 长度');
  }
  const ciphertext = base64ToBytes(ciphertextBase64);
  const plainBuf = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: nonce },
    encKey,
    ciphertext
  );
  return new Uint8Array(plainBuf);
}

export async function computeBlobHmacId(
  macKey: CryptoKey,
  plaintextBytes: Uint8Array
): Promise<string> {
  const sig = await globalThis.crypto.subtle.sign('HMAC', macKey, toOwnedBytes(plaintextBytes));
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Derive an opaque remote CAS blob key from the local plaintext SHA-256 blobId so
 * any device with the vault's `macKey` can look up an encrypted attachment without
 * revealing the plaintext content hash to the sync server.
 */
export async function computeBlobLookupId(macKey: CryptoKey, plainBlobId: string): Promise<string> {
  const bytes = new TextEncoder().encode(`cure-blob-v1:${plainBlobId}`);
  const sig = await globalThis.crypto.subtle.sign('HMAC', macKey, bytes);
  return bytesToHex(new Uint8Array(sig));
}

export async function encryptSyncOpEnvelope<
  T extends {
    encryptionMode: 'none' | 'e2ee';
    keyId: string | null;
    nonce: string | null;
    payload: string;
  }
>(op: T, keys: DerivedVaultKeys): Promise<T> {
  if (op.encryptionMode === 'e2ee') return op;
  const enc = await encryptPayload(keys.encKey, base64ToBytes(op.payload));
  return {
    ...op,
    encryptionMode: 'e2ee',
    keyId: keys.keyId,
    nonce: enc.nonce,
    payload: enc.ciphertext
  };
}

/**
 * Atomically validate and decrypt a batch of `SyncOpEnvelope` / `SequencedOp` records.
 * If ANY op is encrypted and `keys` is missing, `keyId` mismatches, or AES-GCM authentication
 * fails, throws BEFORE returning any op so callers never advance cursors past undecrypted ops.
 */
export async function decryptSyncOpBatch<
  T extends {
    encryptionMode: 'none' | 'e2ee';
    keyId: string | null;
    nonce: string | null;
    payload: string;
  }
>(ops: readonly T[], keys: DerivedVaultKeys | null): Promise<T[]> {
  const out: T[] = [];
  for (const op of ops) {
    if (op.encryptionMode === 'e2ee') {
      if (!keys || !op.nonce) {
        throw new Error('远端包含端到端加密记录，请先输入加密口令后再同步');
      }
      if (op.keyId && op.keyId !== keys.keyId) {
        throw new Error(`加密口令或盐值不匹配（远端指纹 ${op.keyId}，本机指纹 ${keys.keyId}）`);
      }
      try {
        const plain = await decryptPayload(keys.encKey, op.nonce, op.payload);
        out.push({
          ...op,
          encryptionMode: 'none',
          keyId: null,
          nonce: null,
          payload: bytesToBase64(plain)
        });
      } catch {
        throw new Error('端到端加密口令不正确或远端密文校验失败');
      }
    } else {
      out.push(op);
    }
  }
  return out;
}
