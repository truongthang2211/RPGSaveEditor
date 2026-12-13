import { aesCbcKeyFits, aesEcbKeyFits, base64ToBytes, bytesToBase64, decryptAesCbc, decryptAesEcb, encryptAesCbc, encryptAesEcb, looksLikeAesEcbBase64 } from './aesEcb';
import { decryptEs3, encryptEs3, looksEncrypted, passwordFits } from './es3crypto';

/** The encryption schemes a save's bytes can be: Easy Save's, or the hand-rolled AES ones (see aesEcb.ts). */
export type CipherKind = 'es3' | 'aesEcb' | 'aesEcbBin' | 'aesCbc';

export interface DetectedCipher {
  kind: CipherKind;
  /** Whether the file had a BOM before its content; only meaningful for a Base64-text cipher (the others are raw binary, with no BOM of their own). */
  bom: boolean;
  /** Cheap check: whether `candidate` could be the password/key, for trying many of them. */
  fits(candidate: string): boolean | Promise<boolean>;
  /** The decrypted bytes for `candidate`, or null when it's wrong. */
  decrypt(candidate: string): Promise<Uint8Array | null> | (Uint8Array | null);
}

const decodeUtf8 = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/**
 * The encryption schemes `bytes` might be in (checked by shape, not by trying
 * to decrypt), most likely first; empty when none. Raw binary in whole blocks
 * could be Easy Save's or the hand-rolled AES-CBC: both are tried.
 */
export function detectCiphers(bytes: Uint8Array): DetectedCipher[] {
  const text = decodeUtf8(bytes);
  if (text !== null) {
    const bom = text.startsWith('﻿');
    const body = (bom ? text.slice(1) : text).trim();
    if (looksLikeAesEcbBase64(body)) {
      const cipherBytes = base64ToBytes(body);
      return [{ kind: 'aesEcb', bom, fits: (candidate) => aesEcbKeyFits(cipherBytes, candidate), decrypt: (candidate) => decryptAesEcb(cipherBytes, candidate) }];
    }
  }
  if (!looksEncrypted(bytes)) return [];
  return [
    { kind: 'es3', bom: false, fits: (candidate) => passwordFits(bytes, candidate), decrypt: (candidate) => decryptEs3(bytes, candidate) },
    { kind: 'aesCbc', bom: false, fits: (candidate) => aesCbcKeyFits(bytes, candidate), decrypt: (candidate) => decryptAesCbc(bytes, candidate) },
    { kind: 'aesEcbBin', bom: false, fits: (candidate) => aesEcbKeyFits(bytes, candidate), decrypt: (candidate) => decryptAesEcb(bytes, candidate) },
  ];
}

/**
 * Whether `bytes` look like an encrypted save: recognises one under an
 * extension none of the formats list. Text only counts when it is Base64 of
 * whole blocks, so a text file whose length happens to be a multiple of 16
 * isn't taken for one.
 */
export function looksLikeEncryptedSave(bytes: Uint8Array): boolean {
  const text = decodeUtf8(bytes);
  if (text === null) return looksEncrypted(bytes);
  return looksLikeAesEcbBase64(text.replace(/^﻿/, '').trim());
}

/** Encrypts `plain` back into a file's bytes for the given cipher kind. */
export async function encryptFor(kind: CipherKind, plain: Uint8Array, password: string, bom: boolean): Promise<Uint8Array> {
  if (kind === 'aesEcb') return new TextEncoder().encode((bom ? '﻿' : '') + bytesToBase64(encryptAesEcb(plain, password)));
  if (kind === 'aesEcbBin') return encryptAesEcb(plain, password);
  if (kind === 'aesCbc') return encryptAesCbc(plain, password);
  return encryptEs3(plain, password);
}
