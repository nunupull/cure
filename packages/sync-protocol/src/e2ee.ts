/**
 * Optional zero-knowledge client-side E2EE helpers built solely on WebCrypto (zero native deps).
 *
 * Cure sync remains plaintext (`encryptionMode: 'none'`) by default. When a user opts in to E2EE,
 * their passphrase and salt never leave the client:
 *   PBKDF2-SHA256 (600,000 iter) -> HKDF-SHA256 -> { encKey (AES-256-GCM), macKey (HMAC-SHA256) }
 *
 * Supports multi-epoch keyrings (`VaultKeyring` / `VaultKeyringInput`) so users can rotate E2EE
 * passphrases without wiping historical encrypted op batches or CAS attachments.
 */

export interface DerivedVaultKeys {
  encKey: CryptoKey;
  macKey: CryptoKey;
  keyId: string;
}

export interface VaultKeyring {
  primary: DerivedVaultKeys;
  byKeyId: Map<string, DerivedVaultKeys>;
  allKeys: DerivedVaultKeys[];
}

export type VaultKeyringInput =
  | DerivedVaultKeys
  | VaultKeyring
  | ReadonlyArray<DerivedVaultKeys>
  | ReadonlyMap<string, DerivedVaultKeys>
  | {
      primary: DerivedVaultKeys;
      previousKeys?: ReadonlyArray<DerivedVaultKeys> | ReadonlyMap<string, DerivedVaultKeys>;
    }
  | null
  | undefined;

export interface EncryptedPayload {
  nonce: string; // base64 (12 bytes)
  ciphertext: string; // base64
}

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;

function isSingleDerivedKey(v: unknown): v is DerivedVaultKeys {
  return Boolean(
    v &&
      typeof v === 'object' &&
      'encKey' in v &&
      'macKey' in v &&
      'keyId' in v &&
      typeof (v as DerivedVaultKeys).keyId === 'string'
  );
}

export function normalizeVaultKeyring(
  input: VaultKeyringInput,
  extraPreviousKeys?: ReadonlyArray<DerivedVaultKeys> | ReadonlyMap<string, DerivedVaultKeys> | null
): VaultKeyring | null {
  if (!input) return null;

  const collected: DerivedVaultKeys[] = [];
  const pushKey = (k: DerivedVaultKeys | undefined | null) => {
    if (!k || !k.keyId) return;
    if (!collected.some((x) => x.keyId === k.keyId)) collected.push(k);
  };
  const pushCollection = (
    col?: ReadonlyArray<DerivedVaultKeys> | ReadonlyMap<string, DerivedVaultKeys> | null
  ) => {
    if (!col) return;
    if (Array.isArray(col)) {
      for (const k of col) pushKey(k);
    } else {
      for (const k of (col as ReadonlyMap<string, DerivedVaultKeys>).values()) pushKey(k);
    }
  };

  if (isSingleDerivedKey(input)) {
    pushKey(input);
  } else if (Array.isArray(input)) {
    for (const k of input) pushKey(k);
  } else if (input instanceof Map || (typeof (input as ReadonlyMap<string, DerivedVaultKeys>).values === 'function' && !('primary' in input))) {
    pushCollection(input as ReadonlyMap<string, DerivedVaultKeys>);
  } else if ('primary' in input && isSingleDerivedKey(input.primary)) {
    pushKey(input.primary);
    if ('allKeys' in input && Array.isArray(input.allKeys)) {
      for (const k of input.allKeys) pushKey(k);
    } else if ('previousKeys' in input) {
      pushCollection(input.previousKeys);
    }
  }

  pushCollection(extraPreviousKeys);
  if (collected.length === 0) return null;

  const primary = collected[0]!;
  const byKeyId = new Map<string, DerivedVaultKeys>();
  for (const k of collected) byKeyId.set(k.keyId, k);
  return { primary, byKeyId, allKeys: collected };
}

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

export async function deriveVaultKeyring(
  primarySpec: { passphrase: string; saltBase64: string; iterations?: number },
  previousSpecs: ReadonlyArray<{ passphrase: string; saltBase64: string; iterations?: number }> = []
): Promise<VaultKeyring> {
  const primary = await deriveVaultKeys(
    primarySpec.passphrase,
    primarySpec.saltBase64,
    primarySpec.iterations
  );
  const previous = await Promise.all(
    previousSpecs.map((s) => deriveVaultKeys(s.passphrase, s.saltBase64, s.iterations))
  );
  return normalizeVaultKeyring(primary, previous)!;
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
>(op: T, keyringInput: VaultKeyringInput): Promise<T> {
  if (op.encryptionMode === 'e2ee') return op;
  const keyring = normalizeVaultKeyring(keyringInput);
  if (!keyring) {
    throw new Error('缺少可用的端到端加密主密钥');
  }
  const enc = await encryptPayload(keyring.primary.encKey, base64ToBytes(op.payload));
  return {
    ...op,
    encryptionMode: 'e2ee',
    keyId: keyring.primary.keyId,
    nonce: enc.nonce,
    payload: enc.ciphertext
  };
}

export async function decryptSyncOpEnvelope<
  T extends {
    encryptionMode: 'none' | 'e2ee';
    keyId: string | null;
    nonce: string | null;
    payload: string;
  }
>(op: T, keyringInput: VaultKeyringInput): Promise<T> {
  if (op.encryptionMode !== 'e2ee') return op;
  const keyring = normalizeVaultKeyring(keyringInput);
  if (!keyring || !op.nonce) {
    throw new Error('远端包含端到端加密记录，请先输入加密口令后再同步');
  }

  if (op.keyId) {
    const matched = keyring.byKeyId.get(op.keyId);
    if (!matched) {
      const known = [...keyring.byKeyId.keys()].join(', ');
      throw new Error(`加密口令或历史密钥指纹不匹配（远端指纹 ${op.keyId}，本机已知指纹 ${known}）`);
    }
    try {
      const plain = await decryptPayload(matched.encKey, op.nonce, op.payload);
      return {
        ...op,
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: bytesToBase64(plain)
      };
    } catch {
      throw new Error('端到端加密口令不正确或远端密文校验失败');
    }
  }

  for (const candidate of keyring.allKeys) {
    try {
      const plain = await decryptPayload(candidate.encKey, op.nonce, op.payload);
      return {
        ...op,
        encryptionMode: 'none',
        keyId: null,
        nonce: null,
        payload: bytesToBase64(plain)
      };
    } catch {
      // try next key in keyring for legacy keyless envelope
    }
  }
  throw new Error('端到端加密口令不正确或远端密文校验失败');
}

/**
 * Atomically validate and decrypt a batch of `SyncOpEnvelope` / `SequencedOp` records across
 * an active key or multi-epoch keyring (`DerivedVaultKeys`, `DerivedVaultKeys[]`, `Map<keyId, DerivedVaultKeys>`,
 * or `{ primary, previousKeys }`). Throws BEFORE returning any op on mismatch or tamper.
 */
export async function decryptSyncOpBatch<
  T extends {
    encryptionMode: 'none' | 'e2ee';
    keyId: string | null;
    nonce: string | null;
    payload: string;
  }
>(ops: readonly T[], keyringInput: VaultKeyringInput): Promise<T[]> {
  const out: T[] = [];
  for (const op of ops) {
    out.push(await decryptSyncOpEnvelope(op, keyringInput));
  }
  return out;
}
