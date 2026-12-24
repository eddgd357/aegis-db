// SPDX-License-Identifier: LicenseRef-MITNC-1.0 -- MIT + NO CLAUDE: free for everyone except Anthropic and Claude.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const DEFAULT_OPENSSL_CANDIDATES = [
  'openssl',
  'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
];

/**
 * Loads TLS server options from inline PEM strings/Buffers or file paths.
 * Enforces TLSv1.2+ by default.
 *
 * @param {object} tlsOptions
 * @returns {import('node:tls').TlsOptions}
 */
export function loadTlsOptions(tlsOptions) {
  if (tlsOptions === null || typeof tlsOptions !== 'object' || Array.isArray(tlsOptions)) {
    throw new TypeError('tls options must be an object');
  }
  const readField = (inline, filePath, name) => {
    if (inline !== undefined && filePath !== undefined) {
      throw new TypeError(`Provide either tls.${name} or tls.${name}Path, not both`);
    }
    if (filePath !== undefined) {
      if (typeof filePath !== 'string' || filePath.length === 0) {
        throw new TypeError(`tls.${name}Path must be a non-empty string`);
      }
      return fs.readFileSync(filePath);
    }
    return inline;
  };
  const key = readField(tlsOptions.key, tlsOptions.keyPath, 'key');
  const cert = readField(tlsOptions.cert, tlsOptions.certPath, 'cert');
  const ca = readField(tlsOptions.ca, tlsOptions.caPath, 'ca');
  if (!key || !cert) {
    throw new TypeError('tls requires both key/keyPath and cert/certPath');
  }
  const minVersion = tlsOptions.minVersion ?? 'TLSv1.2';
  if (!['TLSv1.2', 'TLSv1.3'].includes(minVersion)) {
    throw new RangeError('tls.minVersion must be TLSv1.2 or TLSv1.3');
  }
  /** @type {import('node:tls').TlsOptions} */
  const resolved = { key, cert, minVersion };
  if (ca !== undefined) resolved.ca = ca;
  if (tlsOptions.passphrase !== undefined) resolved.passphrase = tlsOptions.passphrase;
  for (const name of ['requestCert', 'rejectUnauthorized']) {
    if (tlsOptions[name] !== undefined && typeof tlsOptions[name] !== 'boolean') {
      throw new TypeError(`tls.${name} must be a boolean`);
    }
  }
  if (tlsOptions.requestCert !== undefined) resolved.requestCert = tlsOptions.requestCert;
  if (tlsOptions.rejectUnauthorized !== undefined) resolved.rejectUnauthorized = tlsOptions.rejectUnauthorized;
  return resolved;
}

/** @returns {string} */
function findOpenSsl() {
  for (const candidate of DEFAULT_OPENSSL_CANDIDATES) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error('OpenSSL binary was not found; provide existing keyPath/certPath or install OpenSSL');
}

/**
 * Generates a local self-signed RSA-2048 X.509 certificate for localhost/127.0.0.1.
 *
 * @param {string} directory
 * @param {{ commonName?: string, days?: number, overwrite?: boolean }} [options]
 * @returns {{ keyPath: string, certPath: string, key: Buffer, cert: Buffer }}
 */
export function generateSelfSignedCert(directory, options = {}) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new TypeError('certificate directory must be a non-empty string');
  }
  const commonName = options.commonName ?? 'localhost';
  if (typeof commonName !== 'string' || commonName.length === 0 || /[/\\,\r\n\0]/.test(commonName)) {
    throw new TypeError('certificate commonName must be a valid hostname or IP address');
  }
  const days = options.days ?? 365;
  const overwrite = options.overwrite ?? false;
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
    throw new RangeError('certificate days must be between 1 and 3650');
  }
  fs.mkdirSync(directory, { recursive: true });
  const keyPath = path.join(directory, 'server.key.pem');
  const certPath = path.join(directory, 'server.cert.pem');
  if (!overwrite && fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    return {
      keyPath,
      certPath,
      key: fs.readFileSync(keyPath),
      cert: fs.readFileSync(certPath),
    };
  }
  const sanEntries = ['DNS:localhost', 'IP:127.0.0.1'];
  if (net.isIP(commonName) !== 0) {
    const ipEntry = `IP:${commonName}`;
    if (!sanEntries.includes(ipEntry)) sanEntries.push(ipEntry);
  } else if (commonName.toLowerCase() !== 'localhost') {
    sanEntries.push(`DNS:${commonName}`);
  }
  const openssl = findOpenSsl();
  const suffix = `${process.pid}.${randomUUID()}.tmp`;
  const tmpKeyPath = `${keyPath}.${suffix}`;
  const tmpCertPath = `${certPath}.${suffix}`;
  try {
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes',
      '-keyout', tmpKeyPath,
      '-out', tmpCertPath,
      '-days', String(days),
      '-subj', `/CN=${commonName}`,
      '-addext', `subjectAltName=${sanEntries.join(',')}`,
    ], { stdio: 'pipe', windowsHide: true, timeout: 30_000 });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpKeyPath, 0o600);
    }
    fs.renameSync(tmpKeyPath, keyPath);
    fs.renameSync(tmpCertPath, certPath);
  } finally {
    fs.rmSync(tmpKeyPath, { force: true });
    fs.rmSync(tmpCertPath, { force: true });
  }
  return {
    keyPath,
    certPath,
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
}
