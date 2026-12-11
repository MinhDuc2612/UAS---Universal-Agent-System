/**
 * UAS — Ed25519 signatures + SHA-256 checksums.
 *
 * Shared by org policy distribution (SG-017) and offline updates (IF-012):
 * the publisher signs with a private key it keeps; every UAS instance holds
 * only the public key and refuses anything that does not verify.
 */
import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';

/** Hex SHA-256 of text or bytes. */
export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A new Ed25519 key pair as PEM strings. */
export function generateSigningKeys(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/** Sign `data` with an Ed25519 private key (PEM). Returns base64. */
export function signData(data: string | Buffer, privateKeyPem: string): string {
  return sign(null, Buffer.from(data), privateKeyPem).toString('base64');
}

/** True only when `signature` (base64) is a valid Ed25519 signature of `data`. Bad keys or input → false. */
export function verifyData(data: string | Buffer, signature: string, publicKeyPem: string): boolean {
  try {
    return verify(null, Buffer.from(data), publicKeyPem, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
