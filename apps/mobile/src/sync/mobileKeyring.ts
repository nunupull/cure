/**
 * Multi-epoch zero-knowledge E2EE keyring helpers for Cure Mobile (`v0.7.0`):
 * - Preserves up to 8 historical key epochs (`previousEpochs`) when rotating passphrases
 *   on mobile or importing `cure-sync://v1/` pairing bundles from Windows Desktop.
 * - Derives a unified `@cure/sync-protocol` `VaultKeyring` for Cloud, WebDAV, and S3 sync.
 */

import {
  base64ToBytes,
  computeBlobLookupId,
  deriveVaultKeyring,
  deriveVaultKeys,
  generateSaltBase64,
  type DerivedVaultKeys,
  type VaultKeyring
} from '@cure/sync-protocol';
import type { MobileE2eeEpoch, MobileE2eeSessionConfig } from './offlineVaultCache';

export const MAX_MOBILE_E2EE_PREVIOUS_EPOCHS = 8;

export interface BuildMobileE2eeInput {
  enabled: boolean;
  passphrase?: string;
  salt?: string;
  previousPassphrase?: string;
  previousSalt?: string;
  previousEpochs?: ReadonlyArray<MobileE2eeEpoch>;
}

export async function buildMobileE2eeConfigWithRotation(
  params?: BuildMobileE2eeInput,
  priorConfig?: MobileE2eeSessionConfig
): Promise<MobileE2eeSessionConfig | undefined> {
  if (!params?.enabled) return undefined;
  const passphrase = (params.passphrase ?? '').trim();
  if (passphrase.length < 8) {
    throw new Error('端到端加密口令至少需要 8 个字符');
  }
  const salt = (params.salt ?? '').trim() || generateSaltBase64();
  const primary = await deriveVaultKeys(passphrase, salt);

  const collected: MobileE2eeEpoch[] = [];
  const pushEpoch = (ep: MobileE2eeEpoch | undefined | null) => {
    if (!ep || !ep.salt || !ep.keyId || ep.keyId === primary.keyId) return;
    const existingIdx = collected.findIndex((x) => x.keyId === ep.keyId);
    if (existingIdx >= 0) {
      if (!collected[existingIdx]!.passphrase && ep.passphrase) {
        collected[existingIdx] = { ...collected[existingIdx]!, passphrase: ep.passphrase };
      }
      return;
    }
    if (collected.length < MAX_MOBILE_E2EE_PREVIOUS_EPOCHS) {
      collected.push({
        ...(ep.passphrase ? { passphrase: ep.passphrase } : {}),
        salt: ep.salt,
        keyId: ep.keyId
      });
    }
  };

  if (priorConfig?.enabled && priorConfig.passphrase && priorConfig.salt) {
    pushEpoch({
      passphrase: priorConfig.passphrase,
      salt: priorConfig.salt,
      keyId: priorConfig.keyId
    });
  }

  const explicitPrevPass = (params.previousPassphrase ?? '').trim();
  const explicitPrevSalt = (params.previousSalt ?? '').trim();
  if (explicitPrevPass.length >= 1 && explicitPrevSalt.length >= 8) {
    const prevDerived = await deriveVaultKeys(explicitPrevPass, explicitPrevSalt);
    pushEpoch({
      passphrase: explicitPrevPass,
      salt: explicitPrevSalt,
      keyId: prevDerived.keyId
    });
  }

  for (const ep of params.previousEpochs ?? []) {
    if (ep.passphrase && ep.salt && !ep.keyId) {
      try {
        const derived = await deriveVaultKeys(ep.passphrase, ep.salt);
        pushEpoch({ passphrase: ep.passphrase, salt: ep.salt, keyId: derived.keyId });
      } catch {
        // ignore invalid epoch
      }
    } else {
      pushEpoch(ep);
    }
  }
  for (const ep of priorConfig?.previousEpochs ?? []) {
    pushEpoch(ep);
  }

  return {
    enabled: true,
    passphrase,
    salt,
    keyId: primary.keyId,
    ...(collected.length > 0 ? { previousEpochs: collected } : {})
  };
}

export function buildKeyringCacheSignature(cfg?: MobileE2eeSessionConfig): string {
  if (!cfg?.enabled || !cfg.passphrase || !cfg.salt) return '';
  const prevPart = (cfg.previousEpochs ?? [])
    .filter((e) => Boolean(e.passphrase && e.salt))
    .map((e) => `${e.keyId}:${e.passphrase}:${e.salt}`)
    .join('|');
  return `${cfg.keyId}:${cfg.passphrase}:${cfg.salt}#${prevPart}`;
}

export async function deriveMobileSessionKeyring(
  cfg?: MobileE2eeSessionConfig
): Promise<VaultKeyring | null> {
  if (!cfg?.enabled || !cfg.passphrase || !cfg.salt) return null;
  const prevSpecs = (cfg.previousEpochs ?? [])
    .filter((ep): ep is Required<Pick<MobileE2eeEpoch, 'passphrase' | 'salt'>> & MobileE2eeEpoch =>
      Boolean(ep.passphrase && ep.salt)
    )
    .map((ep) => ({ passphrase: ep.passphrase, saltBase64: ep.salt }));
  return deriveVaultKeyring({ passphrase: cfg.passphrase, saltBase64: cfg.salt }, prevSpecs);
}

export async function resolveMobileBlobLookupEntries(
  keyring: VaultKeyring,
  plainBlobId: string
): Promise<Array<{ lookupId: string; keys: DerivedVaultKeys }>> {
  const out: Array<{ lookupId: string; keys: DerivedVaultKeys }> = [];
  const seen = new Set<string>();
  for (const keys of keyring.allKeys) {
    const lookupId = await computeBlobLookupId(keys.macKey, plainBlobId);
    if (!seen.has(lookupId)) {
      seen.add(lookupId);
      out.push({ lookupId, keys });
    }
  }
  return out;
}

const utf8Decoder = new TextDecoder();

export function extractJwtSubjectUserId(jwtToken?: string): string | null {
  if (!jwtToken) return null;
  const parts = jwtToken.trim().split('.');
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    const json = utf8Decoder.decode(base64ToBytes(padded + '='.repeat(padLen)));
    const payload = JSON.parse(json) as { sub?: unknown };
    return typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : null;
  } catch {
    return null;
  }
}
