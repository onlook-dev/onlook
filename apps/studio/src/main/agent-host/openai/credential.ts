import electron from 'electron';

/**
 * The OS keychain, through Electron. `safeStorage` is the only place a provider key can rest on
 * disk, and it refuses rather than falls back to plaintext: a build without a keychain must not
 * silently write the secret in the clear.
 */
function secureStorageAvailable(): boolean {
  try {
    return electron.safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

class SecureStorageUnavailable extends Error {
  constructor() {
    super('This computer has no secure storage for the API key.');
    this.name = 'SecureStorageUnavailable';
  }
}

export function encryptApiKey(plain: string): string {
  if (!secureStorageAvailable()) throw new SecureStorageUnavailable();
  return electron.safeStorage.encryptString(plain).toString('base64');
}

export function decryptApiKey(cipher: string): string {
  if (!secureStorageAvailable()) throw new SecureStorageUnavailable();
  return electron.safeStorage.decryptString(Buffer.from(cipher, 'base64'));
}
