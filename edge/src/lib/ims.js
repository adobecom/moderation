/// <reference types="@fastly/js-compute" />
/*
 * Adobe IMS: sign-in redirect (SUSI) and aux_sid exchange.
 * IMS hosts live in code, not config, so a config edit can't send the client secret to another host.
 */
import { CacheOverride } from 'fastly:cache-override';
import { ConfigError, UnavailableError } from './errors.js';
import { getConfigValue, getSecret } from './secrets.js';

const IMS_HOSTS = {
  stage: 'https://ims-na1-stg1.adobelogin.com',
  prod: 'https://ims-na1.adobelogin.com',
};
const IMS_CLIENT_SECRET_KEYS = { stage: 'IMS_CLIENT_SECRET_STAGE', prod: 'IMS_CLIENT_SECRET_PROD' };
// openid gives userId, email and emailVerified (email only for internal clients).
const IMS_SCOPE = 'openid,AdobeID';

// IMS calls carry the client secret and the user's session; never cache them.
const NO_CACHE = new CacheOverride('pass');

function imsHost(env) {
  if (!Object.hasOwn(IMS_HOSTS, env)) throw new ConfigError(`unknown env "${env}" for IMS`);
  return IMS_HOSTS[env];
}

function getClientId() {
  const clientId = getConfigValue('IMS_CLIENT_ID');
  if (!clientId) throw new ConfigError('IMS_CLIENT_ID is not configured');
  return clientId;
}

async function getClientSecret(env) {
  const key = IMS_CLIENT_SECRET_KEYS[env];
  const secret = key ? await getSecret(key) : null;
  if (!secret) throw new ConfigError(`${key ?? 'IMS client secret'} is missing`);
  return secret;
}

// IMS sign-in (SUSI) URL that brings the user back to returnUrl. returnUrl must match the client's
// redirect URI patterns in IMSS. Implicit grant: IMS appends the token to the URL fragment, which
// never reaches the server; the gate only relies on the aux_sid cookie IMS sets on .adobe.com.
export function imsLoginUrl(env, returnUrl) {
  const url = new URL('/ims/authorize/v2', imsHost(env));
  url.search = new URLSearchParams({
    client_id: getClientId(),
    redirect_uri: returnUrl,
    scope: IMS_SCOPE,
    response_type: 'token',
  }).toString();
  return url.href;
}

function handleExchangeError(status, error) {
  console.log(`IMS aux_sid exchange failed: ${status} ${error ?? ''}`.trim());
  if (status === 429 || status >= 500) throw new UnavailableError(`IMS returned ${status}`);
  if (['invalid_client', 'unauthorized_client', 'invalid_scope'].includes(error) || status === 401) {
    throw new ConfigError(`IMS client misconfigured: ${error ?? status}`);
  }
  // invalid_parameter_value (can't decrypt / no session), bad_request, ride_AdobeID_*: sign in again.
  return null;
}

// The exact place of the projected profile in the response isn't documented; accept it at the top
// level or nested. Falls back to the profile endpoint (fetchProfile) when it isn't there.
function findProfile(body) {
  const candidates = [body?.profile, body?.user_profile, body];
  return candidates.find((p) => p && typeof p.email === 'string') ?? null;
}

async function imsFetch(url, init) {
  try {
    return await fetch(url, { ...init, cacheOverride: NO_CACHE });
  } catch (err) {
    throw new UnavailableError(`IMS request failed: ${err.message}`);
  }
}

async function fetchProfile(host, clientId, accessToken) {
  if (!accessToken) return null;
  const url = new URL('/ims/profile/v1', host);
  url.searchParams.set('client_id', clientId);
  const resp = await imsFetch(url, { headers: { authorization: `Bearer ${accessToken}` } });
  if (resp.status === 401 || resp.status === 403) return null;
  if (!resp.ok) throw new UnavailableError(`IMS profile returned ${resp.status}`);
  return resp.json().catch(() => null);
}

function toBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

// Exchanges aux_sid for a token plus profile (grant_type=aux_sid_exchange).
export async function exchangeAuxSid(auxSid, env) {
  const host = imsHost(env);
  const clientId = getClientId();
  const resp = await imsFetch(new URL('/ims/token/v3', host), {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'aux_sid_exchange',
      client_id: clientId,
      client_secret: await getClientSecret(env),
      aux_sid: auxSid,
      scope: IMS_SCOPE,
      project_user_profile: 'true',
    }),
  });

  const body = await resp.json().catch(() => null);
  if (!resp.ok) return handleExchangeError(resp.status, body?.error);

  const profile = findProfile(body) ?? await fetchProfile(host, clientId, body?.access_token);
  if (!profile) return null;
  return {
    email: typeof profile.email === 'string' ? profile.email : null,
    emailVerified: toBoolean(profile.emailVerified),
    userId: typeof profile.userId === 'string' ? profile.userId : null,
  };
}
