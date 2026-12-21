/// <reference types="@fastly/js-compute" />
import { proxyToOrigin } from './proxy.js';
import { MEDIA_SEGMENT, isCodeAsset } from './paths.js';

export const LOGIN_FAILED_PATH = '/login-failed';

const PUBLIC_PAGES = {
  [LOGIN_FAILED_PATH]: { status: 401, text: 'Sign-in failed, please try again later' },
};

function isPublicPath(pathname) {
  return Object.hasOwn(PUBLIC_PAGES, pathname);
}

const PUBLIC_ASSET_FILES = new Set(['/favicon.ico', '/manifest.json', '/site.webmanifest']);
const PUBLIC_FAVICON = /^\/img\/favicons\/[a-zA-Z0-9_.-]+\.(png|ico|svg|webmanifest)$/;

function isPublicAsset(pathname, method) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  if (MEDIA_SEGMENT.test(pathname)) return false;
  return PUBLIC_ASSET_FILES.has(pathname) || isCodeAsset(pathname) || PUBLIC_FAVICON.test(pathname);
}

const SUSPICIOUS_PATH = /%2f|%5c|%2e|%00|\\|\/\/|;|(^|\/)\.\.?(\/|$)/i;

export function isSuspiciousPath(rawUrl) {
  const path = rawUrl.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').split(/[?#]/)[0];
  return SUSPICIOUS_PATH.test(path);
}

function renderPublicPage(pathname) {
  const { status, text } = PUBLIC_PAGES[pathname];
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

// Requests that skip sign-in: the placeholder page and the site's public code/assets.
export async function returnPublic(request, { origin }) {
  const { pathname } = new URL(request.url);
  if (isPublicPath(pathname)) return renderPublicPage(pathname);
  if (isPublicAsset(pathname, request.method)) return proxyToOrigin(request, origin);
  return null;
}
