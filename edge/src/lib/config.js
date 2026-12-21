/// <reference types="@fastly/js-compute" />
import { ConfigError } from './errors.js';
import { getConfigValue } from './secrets.js';
import { SITE_ENV } from '../site-env.js';

const ENVS = ['stage', 'prod'];

// Plain path segments only, an optional trailing "/", no bare "/", "//", "..", query or other host.
const STRICT_PATH = /^(\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*)+\/?$/;

function toPagePath(value, env) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && STRICT_PATH.test(value)) return value;
  console.log(`CONFIG "${env}" entry has an invalid noAccessPath; using the built-in /no-access page`);
  return null;
}
const MAX_NO_ACCESS_ALLOW = 20;

function toAllowList(value, env) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    console.log(`CONFIG "${env}" entry has an invalid noAccessAllow (not an array); ignoring it`);
    return [];
  }
  const valid = value.filter((path) => typeof path === 'string' && STRICT_PATH.test(path));
  if (valid.length !== value.length) {
    console.log(`CONFIG "${env}" entry: skipped ${value.length - valid.length} invalid noAccessAllow entries`);
  }
  if (valid.length > MAX_NO_ACCESS_ALLOW) {
    console.log(`CONFIG "${env}" entry: noAccessAllow has more than ${MAX_NO_ACCESS_ALLOW} entries; using the first ${MAX_NO_ACCESS_ALLOW}`);
  }
  return valid.slice(0, MAX_NO_ACCESS_ALLOW);
}

function toHost(value) {
  if (typeof value !== 'string' || !/^[a-z0-9.-]+(:\d+)?$/i.test(value.trim())) return null;
  return value.trim().toLowerCase();
}

function tryJson(value) {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Raw JSON locally; deployed it's base64 JSON (a plain-JSON value makes the config pipeline's
// CDN step fail).
// The config pipeline JSON-escapes some characters in config values: a base64 "=" arrived as "\u003d"
// so the yml value is written without "=" padding, and "\u003d" is turned back into "=" here just in case.
// atob() returns one character per byte; TextDecoder turns the UTF-8 bytes back into text.
export function parseConfig(raw) {
  if (!raw) return {};
  const parsed = tryJson(raw);
  if (parsed) return parsed;
  try {
    const b64 = raw.trim().replace(/\\u003d/gi, '=').replace(/=+$/, '');
    const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, '=');
    const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
    return tryJson(new TextDecoder().decode(bytes)) ?? {};
  } catch {
    return {};
  }
}

function toOrigin(value) {
  if (typeof value !== 'string') return null;
  try {
    const { protocol, origin, hostname } = new URL(value);
    const loopback = ['localhost', '127.0.0.1'].includes(hostname);
    return protocol === 'https:' || (protocol === 'http:' && loopback) ? origin : null;
  } catch {
    return null;
  }
}

function toOriginUrl(path, origin) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return null;
  return `${origin}${path}`;
}

export function loadConfig() {
  const env = SITE_ENV;
  if (!ENVS.includes(env)) throw new ConfigError(`SITE_ENV must be one of ${ENVS.join(', ')}`);

  const raw = getConfigValue('CONFIG');
  const parsed = parseConfig(raw);
  const entry = Object.hasOwn(parsed, env) ? parsed[env] : null;
  if (!entry || typeof entry !== 'object') {
    // Keys and length only, so the log shows whether CONFIG is missing, unparseable or old, without the values.
    const keys = Object.keys(parsed).map((k) => k.slice(0, 60));
    throw new ConfigError(`CONFIG has no "${env}" entry (CONFIG length ${raw?.length ?? 'missing'}, keys ${JSON.stringify(keys)})`);
  }
  const host = toHost(entry.host);
  if (!host) throw new ConfigError(`CONFIG "${env}" entry has no valid host`);
  const origin = toOrigin(entry.origin);
  if (!origin) throw new ConfigError(`CONFIG "${env}" entry has no valid origin`);

  return {
    host,
    origin,
    env,
    accessListUrl: toOriginUrl(entry.accessPath, origin),
    noAccessPath: toPagePath(entry.noAccessPath, env),
    noAccessAllow: toAllowList(entry.noAccessAllow, env),
  };
}
