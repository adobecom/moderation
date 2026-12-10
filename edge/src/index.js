/// <reference types="@fastly/js-compute" />

const ORIGIN = 'https://main--milo--adobecom.aem.live';

// Allowlist: never forward cookies (e.g. .adobe.com aux_sid), authorization or EDS control headers.
const FORWARD_HEADERS = [
  'accept',
  'accept-encoding',
  'accept-language',
  'if-modified-since',
  'if-none-match',
  'range',
  'user-agent',
];

async function handleRequest(req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, HEAD' } });
  }

  const url = new URL(req.url);
  // String concatenation (not new URL(path, ORIGIN)) so paths like `//other.host` stay on ORIGIN.
  const target = `${ORIGIN}${url.pathname}${url.search}`;

  const headers = new Headers();
  FORWARD_HEADERS.forEach((name) => {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  });

  try {
    const res = await fetch(target, { method: req.method, headers });
    const outHeaders = new Headers(res.headers);
    outHeaders.delete('set-cookie');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: outHeaders });
  } catch (err) {
    console.log(`origin fetch failed: ${err?.message}`);
    return new Response('Bad Gateway', { status: 502 });
  }
}

addEventListener('fetch', (event) => event.respondWith(handleRequest(event.request)));
