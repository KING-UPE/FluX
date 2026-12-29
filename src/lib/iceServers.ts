/** Finds the direct route between two devices. Enough for most networks. */
export const STUN_ONLY: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
/** How long connecting waits for the relay list before it starts without one. */
const MAX_WAIT = 5_000;
/** A slow address lookup can take well over ten seconds and still succeed. */
const REQUEST_TIMEOUT = 30_000;
/** Browsers slow down noticeably from five ICE servers on, so keep it to 1 + 3. */
const MAX_TURN_SERVERS = 3;

let cached: RTCIceServer[] | null = null;
let request: Promise<RTCIceServer[] | null> | null = null;

function firstUrl(server: RTCIceServer): string {
  return Array.isArray(server.urls) ? server.urls[0] ?? '' : server.urls;
}

/** Prefer one relay per transport: UDP is fastest, TLS on 443 passes most firewalls. */
function pickTurnServers(servers: RTCIceServer[]): RTCIceServer[] {
  const turn = servers.filter(s => /^turns?:/.test(firstUrl(s)));
  const kindOf = (s: RTCIceServer) => {
    const url = firstUrl(s);
    if (url.startsWith('turns:')) return 'tls';
    return url.includes('transport=tcp') ? 'tcp' : 'udp';
  };
  const picked = ['udp', 'tls', 'tcp']
    .map(kind => turn.find(s => kindOf(s) === kind))
    .filter((s): s is RTCIceServer => !!s);
  return picked.slice(0, MAX_TURN_SERVERS);
}

/** Ask Metered.ca for relay credentials. Null when that fails. */
async function requestIceServers(apiKey: string): Promise<RTCIceServer[] | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
  try {
    const resp = await fetch(
      `https://flux.metered.live/api/v1/turn/credentials?apiKey=${apiKey}`,
      { signal: controller.signal }
    );
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const servers: RTCIceServer[] = await resp.json();
    cached = [...STUN_ONLY, ...pickTurnServers(servers)];
    return cached;
  } catch (e) {
    // Not cached, so the next connection attempt gets another chance at TURN.
    console.error('[TURN] Could not get relay credentials, using STUN only:', e);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The servers to connect with. Never rejects and never hangs: a slow or failing
 * TURN service must not keep the app from connecting at all. When the relays are
 * slow, this answers without them and hands them to `onLate` once they are here.
 */
export async function fetchIceServers(onLate: (servers: RTCIceServer[]) => void): Promise<RTCIceServer[]> {
  if (cached) return cached;

  const apiKey = process.env.NEXT_PUBLIC_METERED_API_KEY;
  if (!apiKey) {
    console.warn('[TURN] No NEXT_PUBLIC_METERED_API_KEY set. Using STUN only, so some networks will not connect.');
    return STUN_ONLY;
  }

  // Everyone who asks while a request is running shares it.
  const pending = request ??= requestIceServers(apiKey).finally(() => { request = null; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tooSlow = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), MAX_WAIT); });
  const result = await Promise.race([pending, tooSlow]);
  clearTimeout(timer);
  if (result !== 'late') return result ?? STUN_ONLY;

  console.warn('[TURN] The relay list is slow. Starting without it, and adding it when it arrives.');
  void pending.then(servers => { if (servers) onLate(servers); });
  return STUN_ONLY;
}
