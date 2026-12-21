/// <reference types="@fastly/js-compute" />
import { ConfigStore } from 'fastly:config-store';
import { SecretStore } from 'fastly:secret-store';
import { ConfigError } from './errors.js';

// Deployed, the platform doesn't store each `secrets:` key from edgeFunctions.yaml separately: they are bundled
// as one JSON object under the key "secrets" in secret_default (same lookup as SecretStoreManager in Adobe's
// aem-edge-functions-boilerplate, src/lib/config.js). Locally (fastly.toml → edge/.env) each key is its own entry.
// Cached per instance; a failed or missing bundle is retried on the next call.
let bundle;

async function getBundle(store) {
  if (bundle) return bundle;
  try {
    const entry = await store.get('secrets');
    const parsed = entry ? JSON.parse(entry.plaintext()) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) bundle = parsed;
  } catch {
    // No bundle (local development) or not valid JSON: fall back to individual keys.
  }
  return bundle ?? null;
}

// Key names only (never values), for error messages: whether the deployed bundle exists and what it holds.
export async function describeSecrets() {
  try {
    const all = await getBundle(new SecretStore('secret_default'));
    return all ? `bundle keys ${JSON.stringify(Object.keys(all))}` : 'no "secrets" bundle';
  } catch (err) {
    return `secret store error: ${err.message}`;
  }
}

// Reads a secret from secret_default: the deployed bundle first, then the individual key. Returns null when it
// is missing or empty. Never log the value.
export async function getSecret(key) {
  try {
    const store = new SecretStore('secret_default');
    const all = await getBundle(store);
    const fromBundle = all && Object.hasOwn(all, key) ? all[key] : null;
    if (typeof fromBundle === 'string' && fromBundle) return fromBundle;
    const secret = await store.get(key);
    return secret?.plaintext() || null;
  } catch {
    return null;
  }
}

// Reads a value from config_default. A missing store (deployment mistake) throws ConfigError (503), not a 500.
export function getConfigValue(key) {
  let store;
  try {
    store = new ConfigStore('config_default');
  } catch (err) {
    throw new ConfigError(`config store config_default is not available: ${err.message}`);
  }
  return store.get(key);
}
