/**
 * ICE server list for the browsers.
 *
 * STUN lets most peers connect directly. A TURN relay is the fallback for
 * networks that block that (some mobile carriers and offices); the relayed data
 * stays end-to-end encrypted. Configure one of:
 *
 *   Cloudflare:  CLOUDFLARE_TURN_KEY_ID + CLOUDFLARE_TURN_API_TOKEN
 *   Any other:   TURN_URLS (comma-separated) + TURN_USERNAME + TURN_CREDENTIAL
 */
const CREDENTIAL_TTL_S = 24 * 60 * 60;    // must outlast a long transfer
const REFRESH_MS       = 60 * 60 * 1000;
const RETRY_MS         = 60 * 1000;

export function createIceServers(env = process.env) {
  const stun = [...new Set([
    ...list(env.STUN_URL || 'stun:stun.l.google.com:19302'),
    'stun:stun1.l.google.com:19302',
  ])].map((urls) => ({ urls }));

  const turnUrls = list(env.TURN_URLS);
  const fixed = turnUrls.length
    ? [{ urls: turnUrls, username: env.TURN_USERNAME || '', credential: env.TURN_CREDENTIAL || '' }]
    : [];

  const keyId = env.CLOUDFLARE_TURN_KEY_ID;
  const apiToken = env.CLOUDFLARE_TURN_API_TOKEN;
  let cloudflare = [];
  let refreshAt = 0;
  let refreshing = null;

  async function refresh() {
    try {
      const res = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: CREDENTIAL_TTL_S }),
          signal: AbortSignal.timeout(3000),
        });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // Browsers refuse port 53, and only waste time trying it.
      cloudflare = [(await res.json()).iceServers].flat()
        .map((s) => ({ ...s, urls: [s.urls].flat().filter((url) => !/:53(\?|$)/.test(url)) }));
      refreshAt = Date.now() + REFRESH_MS;
    } catch (err) {
      console.error('[ice] Could not get Cloudflare TURN credentials:', err.message);
      refreshAt = Date.now() + RETRY_MS; // keep serving the previous ones meanwhile
    }
  }

  return async function iceServers() {
    if (keyId && apiToken && Date.now() >= refreshAt) {
      refreshing ??= refresh().finally(() => { refreshing = null; });
      await refreshing;
    }
    return [...stun, ...fixed, ...cloudflare];
  };
}

function list(value) {
  return (value || '').split(',').map((s) => s.trim()).filter(Boolean);
}
