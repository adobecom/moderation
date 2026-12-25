import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { authenticate } from '../src/lib/auth.js';

const HOST = 'content-policies.stage.adobe.com';
const ORIGIN = 'https://origin.example';
const CONFIG = {
  host: HOST,
  origin: ORIGIN,
  env: 'stage',
  accessListUrl: `${ORIGIN}/list.json`,
  noAccessPath: null,
  noAccessAllow: [],
};
const EMAIL = 'user@adobe.com';

globalThis.fastlyConfig = { IMS_CLIENT_ID: 'moderation' };
globalThis.fastlySecrets = { SESSION_SECRET_STAGE: 'x'.repeat(64), IMS_CLIENT_SECRET_STAGE: 'client-secret' };

let state;

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
});

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname === '/ims/token/v3') {
    const auxSid = new URLSearchParams(String(init.body)).get('aux_sid');
    return state.ims[auxSid] ?? json(400, { error: 'invalid_parameter_value' });
  }
  if (url.href.startsWith(CONFIG.accessListUrl)) {
    if (!state.listUp) return new Response('error', { status: 503 });
    return json(200, { total: 1, data: [{ email: EMAIL, access: String(state.access) }] });
  }
  return new Response('<html>page</html>', { status: 200, headers: { 'content-type': 'text/html' } });
};

const signedIn = () => json(200, { access_token: 't', profile: { email: EMAIL, emailVerified: true } });

function request(path, { page = true, cookie = 'aux_sid=good' } = {}) {
  const headers = { cookie };
  if (page) headers['sec-fetch-mode'] = 'navigate';
  return new Request(`https://${HOST}${path}`, { headers });
}

const sessionFrom = (response) => response.headers.get('set-cookie').split(';')[0];

beforeEach(() => {
  state = { listUp: true, access: true, ims: { good: signedIn() } };
});

describe('back from IMS: redirects end with "#" so #access_token=… is dropped', () => {
  it('signed in and allowed: clean URL with "#"', async () => {
    const res = await authenticate(request('/page?x=1&moderation_login'), CONFIG);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/page?x=1#');
  });

  it('signed in without access: clean URL with "#"', async () => {
    state.access = false;
    const res = await authenticate(request('/page?moderation_login'), CONFIG);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/page#');
  });

  it('still not signed in: /login-failed with "#"', async () => {
    const res = await authenticate(request('/page?moderation_login', { cookie: 'aux_sid=bad' }), CONFIG);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/login-failed#');
  });

  it('list unreadable: clean URL with "#" (the 503 comes on the clean URL)', async () => {
    state.listUp = false;
    const res = await authenticate(request('/page?moderation_login'), CONFIG);
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/page#');
  });

  it('the sign-in redirect to IMS itself has no "#"', async () => {
    const res = await authenticate(request('/page', { cookie: '' }), CONFIG);
    assert.equal(res.status, 302);
    assert.ok(!res.headers.get('location').includes('#'));
  });
});

describe('access list unreadable: 503 + Retry-After, not the no-access page', () => {
  it('page load after a fresh IMS exchange', async () => {
    state.listUp = false;
    const res = await authenticate(request('/page'), CONFIG);
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '30');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });

  it('non-page request', async () => {
    state.listUp = false;
    const res = await authenticate(request('/data.json', { page: false }), CONFIG);
    assert.equal(res.status, 503);
  });

  it('existing session with access: wiped, denied while down, back once the list is readable', async () => {
    const first = await authenticate(request('/page'), CONFIG);
    assert.equal(first.status, 200);
    const cookie = `aux_sid=good; ${sessionFrom(first)}`;

    state.listUp = false;
    const down = await authenticate(request('/page', { cookie }), CONFIG);
    assert.equal(down.status, 503);
    const wiped = `aux_sid=good; ${sessionFrom(down)}`;
    const asset = await authenticate(request('/data.json', { page: false, cookie: wiped }), CONFIG);
    assert.equal(asset.status, 503);

    state.listUp = true;
    const back = await authenticate(request('/page', { cookie: wiped }), CONFIG);
    assert.equal(back.status, 200);
  });

  it('a real "no" still gets the no-access 403', async () => {
    state.access = false;
    const res = await authenticate(request('/page'), CONFIG);
    assert.equal(res.status, 403);
  });
});

describe('IMS 401 on the aux_sid exchange', () => {
  it('without a client error code: the next aux_sid is tried', async () => {
    state.ims = { other: json(401, {}), good: signedIn() };
    const res = await authenticate(request('/page', { cookie: 'aux_sid=other; aux_sid=good' }), CONFIG);
    assert.equal(res.status, 200);
  });

  it('without a client error code and no other aux_sid: sign-in redirect, not 503', async () => {
    state.ims = { other: json(401, {}) };
    const res = await authenticate(request('/page', { cookie: 'aux_sid=other' }), CONFIG);
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /\/ims\/authorize\/v2/);
  });

  it('invalid_client: config error (503)', async () => {
    state.ims = { good: json(401, { error: 'invalid_client' }) };
    await assert.rejects(authenticate(request('/page'), CONFIG), { status: 503 });
  });
});
