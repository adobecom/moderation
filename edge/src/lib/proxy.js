/// <reference types="@fastly/js-compute" />
import { CacheOverride } from 'fastly:cache-override';
import { UnavailableError } from './errors.js';
import { isCodeAsset } from './paths.js';

// Origin responses are cached 60s in the function's fetch cache (per POP), shared between users. Safe because
// auth runs before the fetch and EDS content is the same for every user. Browsers never cache content (see
// proxyToOrigin()).
const ORIGIN_CACHE = new CacheOverride('override', { ttl: 60 });

// Browser caching. Content (pages, media, JSON, everything else): never. Code (.js/.css in /libs, /blocks,
// /scripts, /styles; see paths.js): briefly, in the browser only ("private": no shared cache).
const NO_STORE = 'private, no-store';
const CODE_CACHE = 'private, max-age=300';

// Allowlist of request headers sent to the origin. Everything else is dropped: cookies (aux_sid,
// the session cookie), authorization, origin, x-forwarded-* and any EDS control headers a client might send.
const FORWARD_HEADERS = [
  'accept',
  'accept-encoding',
  'accept-language',
  'if-modified-since',
  'if-none-match',
  'range',
  'user-agent',
];

// Origin caching headers that must never reach the outer CDN or the browser; only our Cache-Control counts.
// Surrogate-Control / CDN-Cache-Control take precedence over Cache-Control in Fastly and other CDNs.
const DROP_CACHE_HEADERS = [
  'age',
  'cdn-cache-control',
  'edge-control',
  'expires',
  'pragma',
  'surrogate-control',
  'surrogate-key',
];

// Builds the upstream URL on origin's host. Never resolve the path against origin
// (new URL(path, origin)): a path like "//evil.example/x" or "/\evil.example/x" would replace the host
// and the function would serve an attacker's page on the gated domain.
function toUpstreamUrl(requestUrl, origin) {
  const { pathname, search } = new URL(requestUrl);
  const upstream = new URL(origin);
  upstream.pathname = pathname;
  upstream.search = search;
  if (upstream.origin !== new URL(origin).origin) throw new Error(`upstream escaped origin: ${upstream.href}`);
  return upstream;
}

// Same-origin redirects (absolute or relative) become a path on the public domain; redirects to other hosts
// (e.g. from the site's redirects sheet) are left alone.
function toPublicLocation(location, upstreamUrl) {
  try {
    const target = new URL(location, upstreamUrl);
    if (target.origin !== upstreamUrl.origin) return location;
    // "//host/x" would be read by the browser as a protocol-relative URL to another host.
    const pathname = target.pathname.replace(/^\/+/, '/');
    return `${pathname}${target.search}${target.hash}`;
  } catch {
    return location;
  }
}

// Forwards a GET/HEAD request (no body) to the same path on the site's origin. index.js rejects every
// other method before this is reached.
export async function proxyToOrigin(request, origin) {
  const upstreamUrl = toUpstreamUrl(request.url, origin);
  const headers = new Headers();
  FORWARD_HEADERS.forEach((name) => {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  });

  let response;
  try {
    response = await fetch(upstreamUrl, { method: request.method, headers, cacheOverride: ORIGIN_CACHE });
  } catch (err) {
    throw new UnavailableError(`origin request failed: ${err.message}`);
  }

  const result = new Response(response.body, response);
  // Only the function sets cookies (the session cookie); never pass on one from the origin.
  result.headers.delete('set-cookie');
  const location = result.headers.get('location');
  if (location) result.headers.set('location', toPublicLocation(location, upstreamUrl));
  DROP_CACHE_HEADERS.forEach((name) => result.headers.delete(name));
  const code = (result.ok || result.status === 304) && isCodeAsset(upstreamUrl.pathname);
  result.headers.set('cache-control', code ? CODE_CACHE : NO_STORE);
  return result;
}

const NO_ACCESS_FETCH = new CacheOverride('pass');

// Inserts <base href> right after <head>. href is the validated noAccessPath (path characters only).
function withBase(html, href) {
  const tag = `<base href="${href}">`;
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (!head) return `${tag}${html}`;
  const end = head.index + head[0].length;
  return `${html.slice(0, end)}${tag}${html.slice(end)}`;
}

export async function fetchNoAccessPage(request, origin, folder) {
  const url = new URL(origin);
  url.pathname = `${folder}/`;
  const headers = new Headers({ accept: 'text/html', 'accept-encoding': 'identity' });
  ['accept-language', 'user-agent'].forEach((name) => {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  });
  let response;
  try {
    response = await fetch(url, { headers, cacheOverride: NO_ACCESS_FETCH });
  } catch (err) {
    console.log(`no-access page request failed: ${err.message}`);
    return null;
  }
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || !/^text\/html/i.test(type)) {
    console.log(`no-access page unavailable: ${response.status} ${type}`);
    return null;
  }
  const html = withBase(await response.text(), `${folder}/`);
  return new Response(request.method === 'HEAD' ? null : html, {
    status: 403,
    headers: { 'content-type': type, 'cache-control': NO_STORE },
  });
}
