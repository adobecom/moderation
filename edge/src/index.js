/// <reference types="@fastly/js-compute" />
import { loadConfig } from './lib/config.js';
import { authenticate } from './lib/auth.js';
import { isSuspiciousPath, returnPublic } from './lib/public.js';

const textResponse = (status, text, headers = {}) => new Response(text, {
  status,
  headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers },
});

async function handleRequest(event) {
  const { request } = event;
  try {
    // Nothing on the site needs anything but GET/HEAD (sign-in is all redirects), so nothing else is forwarded.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return textResponse(405, 'Method Not Allowed', { allow: 'GET, HEAD' });
    }

    // Throws ConfigError (503) when SITE_ENV / CONFIG are missing or invalid.
    const config = loadConfig();

    if (isSuspiciousPath(request.url)) return textResponse(400, 'Bad Request');

    const publicResponse = await returnPublic(request, config);
    if (publicResponse) return publicResponse;

    return await authenticate(request, config);
  } catch (err) {
    console.log(err);
    // ConfigError / UnavailableError (missing secret or config, IMS or origin down) carry status 503;
    // anything else is a 500.
    return err.status === 503
      ? textResponse(503, 'Service Unavailable', { 'retry-after': '30' })
      : textResponse(500, 'Internal Server Error');
  }
}

addEventListener('fetch', (event) => event.respondWith(handleRequest(event)));
