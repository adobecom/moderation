/// <reference types="@fastly/js-compute" />
/*
 * Session cookie (__Host-moderation_session on https): caches the identity (email) for one aux_sid, and the
 * access decision for that email, so the IMS exchange only runs when aux_sid changes or the session expires.
 */

const SESSION_COOKIE_SECURE = '__Host-moderation_session';
const SESSION_COOKIE_LOCAL = 'moderation_session';

// secure: the request is https. Pass the same value to sessionCookie() and clearSessionCookie().
export function sessionCookieName(secure) {
  return secure ? SESSION_COOKIE_SECURE : SESSION_COOKIE_LOCAL;
}
// Identity lifetime: a fresh IMS exchange is forced at least this often.
const SESSION_MAX_AGE_SECONDS = 1800;

const encoder = new TextEncoder();

// All non-empty values of a cookie, in header order. Browsers send one cookie per domain with the same name
// (e.g. aux_sid from both .adobe.com and .stage.adobe.com), ordered by path length and age, not by domain.
export function getCookies(request, name) {
  const header = request.headers.get('cookie');
  if (!header) return [];
  const values = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) {
      const value = part.slice(eq + 1).trim();
      if (value) values.push(value);
    }
  }
  return values;
}

// Splits on the first '=' only, so values containing '=' (e.g. base64) stay intact.
export function getCookie(request, name) {
  return getCookies(request, name)[0] ?? null;
}

export async function hashAuxSid(auxSid) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(auxSid));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function importHmacKey(raw, usages) {
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

// Labels for the two derived keys; changing one invalidates every existing session.
const ENC_LABEL = 'moderation_session v2 encryption';
const MAC_LABEL = 'moderation_session v2 authentication';
const IV_BYTES = 16;

// Derived once per secret and instance (instance memory may not survive between requests; that only costs
// two HMACs). Keyed by the secret, so a rotated secret gets new keys.
let derived = { secret: null, keys: null };

async function sessionKeys(secret) {
  if (derived.secret === secret) return derived.keys;
  const master = await importHmacKey(encoder.encode(secret), ['sign']);
  const [encRaw, macRaw] = await Promise.all([ENC_LABEL, MAC_LABEL].map(
    (label) => crypto.subtle.sign('HMAC', master, encoder.encode(label)),
  ));
  const keys = {
    enc: await crypto.subtle.importKey('raw', encRaw, { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']),
    mac: await importHmacKey(macRaw, ['sign', 'verify']),
  };
  derived = { secret, keys };
  return keys;
}

function base64urlDecode(value) {
  const b64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '='));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function base64urlEncode(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function readSession(value, secret, host, env) {
  if (!value || !secret) return null;
  const parts = value.split('.');
  if (parts.length !== 3 || parts.some((part) => part === '')) return null;
  const [iv64, ciphertext64, mac64] = parts;
  try {
    const keys = await sessionKeys(secret);
    // Verified before decrypting (crypto.subtle.verify compares in constant time), so a tampered IV or
    // ciphertext never reaches AES-CBC.
    const authentic = await crypto.subtle.verify(
      'HMAC',
      keys.mac,
      base64urlDecode(mac64),
      encoder.encode(`${iv64}.${ciphertext64}`),
    );
    if (!authentic) return null;
    const iv = base64urlDecode(iv64);
    if (iv.length !== IV_BYTES) return null;
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, keys.enc, base64urlDecode(ciphertext64));
    const session = JSON.parse(new TextDecoder().decode(plaintext));
    if (typeof session?.email !== 'string' || session.email === '') return null;
    if (typeof session.auxHash !== 'string' || typeof session.access !== 'boolean') return null;
    if (typeof session.checkedAt !== 'number') return null;
    if (typeof session.exp !== 'number' || Date.now() >= session.exp) return null;
    if (session.host !== host) return null;
    if (session.env !== env) return null;
    return {
      email: session.email,
      auxHash: session.auxHash,
      access: session.access,
      checkedAt: session.checkedAt,
      exp: session.exp,
    };
  } catch {
    return null;
  }
}

// Name, Path, SameSite and Secure must match between set and clear, or the browser won't remove the cookie.
export function serializeCookie(name, value, maxAgeSeconds, secure) {
  const parts = [`${name}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

// exp is omitted for a new session; pass the existing exp to refresh a session without extending it.
export async function sessionCookie({
  email, auxHash, access, checkedAt, host, env, exp = Date.now() + SESSION_MAX_AGE_SECONDS * 1000,
}, secure, secret) {
  const keys = await sessionKeys(secret);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const plaintext = encoder.encode(JSON.stringify({
    email, auxHash, access, checkedAt, host, env, exp,
  }));
  const iv64 = base64urlEncode(iv);
  const ciphertext64 = base64urlEncode(new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, keys.enc, plaintext),
  ));
  const mac64 = base64urlEncode(new Uint8Array(
    await crypto.subtle.sign('HMAC', keys.mac, encoder.encode(`${iv64}.${ciphertext64}`)),
  ));
  const maxAge = Math.max(0, Math.ceil((exp - Date.now()) / 1000));
  return serializeCookie(sessionCookieName(secure), `${iv64}.${ciphertext64}.${mac64}`, maxAge, secure);
}

export function clearSessionCookie(secure) {
  return serializeCookie(sessionCookieName(secure), '', 0, secure);
}
