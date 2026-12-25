/// <reference types="@fastly/js-compute" />
import { CacheOverride } from 'fastly:cache-override';
import { ConfigError } from './errors.js';
import { exchangeAuxSid, imsLoginUrl } from './ims.js';
import { MEDIA_SEGMENT } from './paths.js';
import { fetchNoAccessPage, proxyToOrigin } from './proxy.js';
import { LOGIN_FAILED_PATH } from './public.js';
import { describeSecrets, getSecret } from './secrets.js';
import {
  clearSessionCookie, getCookie, getCookies, hashAuxSid, readSession, sessionCookie, sessionCookieName,
} from './session.js';

const AUX_SID_COOKIE = 'aux_sid';
// A browser can hold one aux_sid per IMS environment (prod on .adobe.com, stage on a narrower domain) and sends
// all of them under the same name, usually the older one first.
const MAX_AUX_SIDS = 2;

// Query parameter added to the IMS return URL (redirect_uri). A page load that carries it is coming back
// from sign-in; if it still can't be authenticated, show an error instead of redirecting to IMS again.
const LOGIN_MARKER = 'moderation_login';

// The access list is never cached for long, so a removal takes effect on the user's next page load.
// Page loads always fetch it fresh. Other requests (images, fetch(), scripts) trust the session's stored
// decision for ACCESS_RECHECK_MS, then re-check against a copy at most 10 s old: an edge-cache copy shared
// on the CDN node, so a burst of parallel requests causes one fetch instead of one per request (Fastly
// also collapses simultaneous fetches of the same URL into one). Instance memory isn't used: it usually
// doesn't survive between requests on Compute. If the list can't be read, nobody gets in (a stored "yes"
// isn't honoured) and the stored decision is wiped (see checkAuth()).
const ACCESS_LIST_FRESH = new CacheOverride('pass');
const ACCESS_LIST_BURST = new CacheOverride('override', { ttl: 10 });
// How long a stored access decision is trusted by requests that aren't page loads.
const ACCESS_RECHECK_MS = 60 * 1000;
// EDS returns at most 1000 rows unless the request passes ?limit=.
const ACCESS_LIST_LIMIT = 5000;

export const AUTH_REASON = {
  LOGIN: 'login', // page load with no or invalid aux_sid: send to IMS sign-in
  LOGIN_FAILED: 'login-failed', // came back from IMS sign-in and still not authenticated
  NO_ACCESS: 'no-access', // valid user, but not on the access list
  SIGNED_IN: 'signed-in', // came back from IMS sign-in and allowed: reload the page without LOGIN_MARKER
  UNAUTHENTICATED: 'unauthenticated', // not a page load (fetch, image, script): 401, never a redirect to IMS
  UNAVAILABLE: 'unavailable', // access list can't be read: 503
};

const RETRY_AFTER_SECONDS = '30';

function noAccessFolder(noAccessPath) {
  return noAccessPath ? noAccessPath.replace(/\/$/, '') : null;
}

// The no-access page for a page load: the origin's no-access folder index, or the built-in text when there is
// no noAccessPath or the page can't be fetched. Always 403, never cached.
async function noAccessResponse(request, { origin, noAccessPath }) {
  const folder = noAccessFolder(noAccessPath);
  const page = folder ? await fetchNoAccessPage(request, origin, folder) : null;
  return page ?? new Response(request.method === 'HEAD' ? null : 'No access', {
    status: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const allow = (cookies) => ({ ok: true, cookies });
const deny = (reason, cookies) => ({ ok: false, reason, cookies });

const SESSION_SECRET_KEYS = { stage: 'SESSION_SECRET_STAGE', prod: 'SESSION_SECRET_PROD' };
const MIN_SECRET_LENGTH = 32;

async function getSessionSecret(env) {
  const key = Object.hasOwn(SESSION_SECRET_KEYS, env) ? SESSION_SECRET_KEYS[env] : null;
  if (!key) throw new ConfigError(`unknown env "${env}" in CONFIG; expected one of: ${Object.keys(SESSION_SECRET_KEYS).join(', ')}`);
  const secret = await getSecret(key);
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    // Length and key names only (never values).
    throw new ConfigError(`${key} is missing or shorter than ${MIN_SECRET_LENGTH} characters `
      + `(length ${secret?.length ?? 0}; ${await describeSecrets()})`);
  }
  return secret;
}

function isLoopbackHost(host) {
  const hostname = String(host).replace(/:\d+$/, '').toLowerCase();
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

// LOCAL DEVELOPMENT ONLY: the browser never sends the .adobe.com aux_sid cookie to 127.0.0.1, so a
// DEV_AUX_SID secret (from edge/.env) can stand in for it.
async function getDevAuxSid(request, host) {
  if (!isLoopbackHost(host) || !isLoopbackHost(new URL(request.url).host)) return null;
  const value = await getSecret('DEV_AUX_SID');
  if (value) console.log('WARNING: using DEV_AUX_SID instead of the aux_sid cookie (local development only)');
  return value;
}

// aux_sid cookie values (at most MAX_AUX_SIDS), or the local DEV_AUX_SID stand-in when there is none.
async function getAuxSids(request, host) {
  const values = getCookies(request, AUX_SID_COOKIE).slice(0, MAX_AUX_SIDS);
  if (values.length) return values;
  const dev = await getDevAuxSid(request, host);
  return dev ? [dev] : [];
}

async function fetchAccessList(accessListUrl, cacheOverride) {
  const url = new URL(accessListUrl);
  url.searchParams.set('limit', String(ACCESS_LIST_LIMIT));
  const resp = await fetch(url, { cacheOverride });
  if (!resp.ok) throw new Error(`access list request failed with status ${resp.status}`);
  const body = await resp.json();
  const rows = body?.data;
  // A 200 with an unexpected body (error object, HTML) is an unreadable list, not an empty one.
  if (!Array.isArray(rows)) throw new Error('access list response has no "data" array');
  if (typeof body.total === 'number' && body.total > rows.length) {
    throw new Error(`access list truncated: ${rows.length} of ${body.total} rows (raise ACCESS_LIST_LIMIT)`);
  }
  return rows;
}

// The first row for the email decides (later duplicates are ignored): true when its access is "true",
// false otherwise or when there is no row. null when the list can't be read or isn't configured
// (no access, and not cached in the session). cacheOverride controls the list fetch's edge caching.
async function checkAccess(email, accessListUrl, cacheOverride) {
  if (!accessListUrl) {
    console.log('access list error: accessPath is missing or invalid in CONFIG');
    return null;
  }
  if (typeof email !== 'string' || email === '') return false;
  try {
    const rows = await fetchAccessList(accessListUrl, cacheOverride);
    const wanted = email.trim().toLowerCase();
    const row = rows.find((r) => String(r?.email ?? '').trim().toLowerCase() === wanted);
    return String(row?.access ?? '').trim().toLowerCase() === 'true';
  } catch (err) {
    console.log(`access list error: ${err.message}`);
    return null;
  }
}

// Page loads read the list fresh; other requests may use the shared copy from the last 10 s.
function lookupAccess(email, accessListUrl, navigation) {
  return checkAccess(email, accessListUrl, navigation ? ACCESS_LIST_FRESH : ACCESS_LIST_BURST);
}

async function checkAuth(request, {
  host, env, accessListUrl,
}, navigation, returning) {
  // Checked first, on every request: a missing or weak secret is a config error, never a silent fallback.
  const secret = await getSessionSecret(env);

  const secure = new URL(request.url).protocol === 'https:';
  const auxSids = await getAuxSids(request, host);
  const rawSession = getCookie(request, sessionCookieName(secure));
  const clearStale = rawSession ? [clearSessionCookie(secure)] : [];

  const needsLogin = (cookies) => {
    if (!navigation) return deny(AUTH_REASON.UNAUTHENTICATED, []);
    return deny(returning ? AUTH_REASON.LOGIN_FAILED : AUTH_REASON.LOGIN, cookies);
  };

  if (auxSids.length === 0) return needsLogin(clearStale);

  const auxHashes = await Promise.all(auxSids.map(hashAuxSid));
  const session = await readSession(rawSession, secret, host, env);
  if (session && auxHashes.includes(session.auxHash)) {
    const { auxHash } = session;
    const age = Date.now() - session.checkedAt;
    if (!navigation && age < ACCESS_RECHECK_MS) {
      return session.access ? allow([]) : deny(AUTH_REASON.NO_ACCESS, []);
    }
    const access = await lookupAccess(session.email, accessListUrl, navigation);
    if (access === null) {
      const wiped = await sessionCookie({
        email: session.email, auxHash, access: false, checkedAt: 0, host, env, exp: session.exp,
      }, secure, secret);
      return deny(AUTH_REASON.UNAVAILABLE, [wiped]);
    }
    const cookies = [await sessionCookie({
      email: session.email, auxHash, access, checkedAt: Date.now(), host, env, exp: session.exp,
    }, secure, secret)];
    return access ? allow(cookies) : deny(AUTH_REASON.NO_ACCESS, cookies);
  }

  // The first aux_sid this site's IMS accepts wins; one from another IMS environment is just rejected (null).
  let user = null;
  let auxHash = null;
  for (let i = 0; i < auxSids.length && !user; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    user = await exchangeAuxSid(auxSids[i], env);
    auxHash = auxHashes[i];
  }
  if (!user) return needsLogin(clearStale);

  if (typeof user.email !== 'string' || user.email === '') {
    console.log('denied: IMS profile has no email');
    return deny(AUTH_REASON.NO_ACCESS, clearStale);
  }
  if (user.emailVerified !== true) {
    console.log(`denied: email not verified (emailVerified: ${user.emailVerified})`);
    return deny(AUTH_REASON.NO_ACCESS, clearStale);
  }
  const access = await lookupAccess(user.email, accessListUrl, navigation);
  if (access === null) return deny(AUTH_REASON.UNAVAILABLE, clearStale);

  const cookies = [await sessionCookie({
    email: user.email, auxHash, access, checkedAt: Date.now(), host, env,
  }, secure, secret)];
  return access ? allow(cookies) : deny(AUTH_REASON.NO_ACCESS, cookies);
}

function isNavigation(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const mode = request.headers.get('sec-fetch-mode');
  if (mode) return mode === 'navigate';
  return (request.headers.get('accept') || '').includes('text/html');
}

// Works on the raw query string, so the rest of the query keeps its exact encoding.
function queryParts(rawUrl) {
  const { search } = new URL(rawUrl);
  return search ? search.slice(1).split('&').filter(Boolean) : [];
}

const isLoginMarker = (part) => part === LOGIN_MARKER || part.startsWith(`${LOGIN_MARKER}=`);

function hasLoginMarker(rawUrl) {
  return queryParts(rawUrl).some(isLoginMarker);
}

// IMS only accepts http for loopback hosts, so local dev returns to http://127.0.0.1:7676/...
function returnUrl(request, host) {
  const { pathname } = new URL(request.url);
  const query = [...queryParts(request.url), LOGIN_MARKER].join('&');
  const scheme = isLoopbackHost(host) ? 'http' : 'https';
  return `${scheme}://${host}${pathname}?${query}`;
}

// Same path and query, minus LOGIN_MARKER. Relative, so it stays on the requested host.
// The trailing "#" stops the browser from carrying over IMS's #access_token=… fragment.
function withoutLoginMarker(rawUrl) {
  const { pathname } = new URL(rawUrl);
  const query = queryParts(rawUrl).filter((part) => !isLoginMarker(part)).join('&');
  return `${query ? `${pathname}?${query}` : pathname}#`;
}

const textResponse = (status, text, headers = {}) => new Response(text, {
  status,
  headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

function authResponse(reason, request, { host, env }) {
  const returning = isNavigation(request) && hasLoginMarker(request.url);
  if (reason === AUTH_REASON.UNAUTHENTICATED) return textResponse(401, 'Sign-in required');
  if (reason === AUTH_REASON.UNAVAILABLE && !returning) {
    return textResponse(503, 'Service Unavailable', { 'retry-after': RETRY_AFTER_SECONDS });
  }
  if (reason === AUTH_REASON.NO_ACCESS && !isNavigation(request)) return textResponse(403, 'Forbidden');

  let location = `${LOGIN_FAILED_PATH}#`;
  if (reason === AUTH_REASON.NO_ACCESS || reason === AUTH_REASON.UNAVAILABLE) {
    location = withoutLoginMarker(request.url);
  }
  if (reason === AUTH_REASON.LOGIN) location = imsLoginUrl(env, returnUrl(request, host));
  if (reason === AUTH_REASON.SIGNED_IN) location = withoutLoginMarker(request.url);
  return new Response(null, {
    status: 302,
    headers: { location, 'cache-control': 'no-store' },
  });
}

// The no-access folder and the pages below it (its index page, gnav/footer fragments, JSON), so the no-access
// page can render for users without access. Authored media (media_<hash>) is never allowed, not even inside the
// folder: EDS serves any hash under any folder, so "/x/no-access/media_<hash>" would return a gated image or video.
function isNoAccessPage(request, { noAccessPath }) {
  const folder = noAccessFolder(noAccessPath);
  if (!folder) return false;
  const { pathname } = new URL(request.url);
  if (MEDIA_SEGMENT.test(pathname)) return false;
  return pathname === folder || pathname.startsWith(`${folder}/`);
}

// One of the exact noAccessAllow paths (validated in config.js).
function isNoAccessAllowed(request, { noAccessAllow }) {
  if (!noAccessAllow?.length) return false;
  const { pathname } = new URL(request.url);
  return noAccessAllow.includes(pathname);
}

/*
 * Returns the Response for a request that needs sign-in: the proxied page, the no-access page (403, served in
 * place), a redirect (IMS sign-in, /login-failed, the clean URL), or a 401/403, with the session cookie changes
 * already applied. The session cookie is __Host-moderation_session on https and moderation_session on local http
 * (sessionCookieName() in session.js); it is encrypted and authenticated with keys derived from the per-env secret.
 *   no aux_sid                         -> IMS sign-in (and clear a leftover session cookie)
 *   session matches an aux_sid hash    -> no IMS call. The session caches the identity (email) for 30 minutes
 *                                         (exp). Page loads always check the email against a fresh access list;
 *                                         other requests reuse the stored decision for 60 s (checkedAt), then
 *                                         re-check against a list copy at most 10 s old. Each check re-encrypts
 *                                         the cookie (exp unchanged). If the list is unreadable, access is denied
 *                                         for everyone (a stored "yes" isn't honoured) and the stored decision is
 *                                         wiped (access false, checkedAt 0).
 *   otherwise                          -> exchange aux_sid with IMS (up to MAX_AUX_SIDS values, first accepted
 *                                         wins); only an email with emailVerified true is accepted (missing or
 *                                         false: no access, no session); check it against the access list and set
 *                                         the session cookie (not when the list is unreadable).
 * Only page loads are sent to IMS or get the no-access page (in place, 403, no redirect); other requests get
 * UNAUTHENTICATED (401, no cookie changes) when not signed in, or a plain 403 when signed in without access.
 * An unreadable access list gives 503 (UNAVAILABLE).
 * Signed-in users without access may still open the no-access folder (noAccessPath and the pages below it, never
 * media_) and the exact noAccessAllow paths, so the no-access page can render.
 * A page load that comes back from IMS (LOGIN_MARKER) gives LOGIN_FAILED instead of LOGIN, and a 302 to the same
 * URL without the marker instead of the proxied page (SIGNED_IN) or the no-access page (NO_ACCESS), so the marker
 * is removed from the address bar.
 * config is { host, origin, env, accessListUrl, noAccessPath, noAccessAllow } from loadConfig().
 */
export async function authenticate(request, config) {
  const navigation = isNavigation(request);
  const returning = navigation && hasLoginMarker(request.url);
  let result = await checkAuth(request, config, navigation, returning);
  if (!result.ok && result.reason === AUTH_REASON.NO_ACCESS
    && (isNoAccessPage(request, config) || isNoAccessAllowed(request, config))) {
    result = allow(result.cookies);
  }
  // Back from IMS sign-in and allowed: reload the page once more without LOGIN_MARKER.
  const reason = result.ok && returning ? AUTH_REASON.SIGNED_IN : result.reason;

  let response;
  if (result.ok && !returning) {
    response = await proxyToOrigin(request, config.origin);
  } else if (reason === AUTH_REASON.NO_ACCESS && navigation && !returning) {
    // No redirect: the no-access page is served in place (403), so the address bar keeps the URL.
    response = await noAccessResponse(request, config);
  } else {
    response = authResponse(reason, request, config);
  }
  for (const cookie of result.cookies) response.headers.append('set-cookie', cookie);
  return response;
}
