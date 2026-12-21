const DEVICE_ROUTE = /^\/d\/((?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|[0-9a-f]{32,64})\/?$/iu;
export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
export const MAX_SAVED_HOSTS = 16;

export interface PairedHost {
  /** Canonical link: origin + device route. */
  url: string;
  deviceId: string;
  name: string;
  lastOpenedAt: number;
}

export interface HostBook {
  hosts: PairedHost[];
  /** URL of the host to open at launch. */
  last: string;
}

export function parsePairingLink(text: unknown): { url: string; deviceId: string } | null {
  let url: URL;
  try {
    url = new URL(String(text ?? '').trim());
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return null;
  if (url.username || url.password) return null;
  const route = DEVICE_ROUTE.exec(url.pathname);
  if (!route) return null;
  const deviceId = route[1].toLowerCase();
  return { url: `${url.origin}/d/${deviceId}/`, deviceId };
}

/** The pairing text a URL the app was opened with carries: `mixdog://pair?link=<pairing link>`,
 *  or a plain https pairing link. Null for every other `mixdog://` link (a desktop session
 *  link), which is not for pairing. */
export function pairingTextFromAppUrl(url: string): string | null {
  // By text: an older WebView parses a custom scheme's URL with no host.
  if (/^mixdog:/iu.test(url) && !/^mixdog:\/\/pair(?=[/?#]|$)/iu.test(url)) return null;
  try {
    return new URL(url).searchParams.get('link') ?? url;
  } catch {
    return url;
  }
}

function defaultHostName(link: { url: string; deviceId: string }): string {
  return `${new URL(link.url).host} · ${link.deviceId.slice(0, 8)}`;
}

export const emptyHostBook = (): HostBook => ({ hosts: [], last: '' });

/** Remember (or refresh) a host and make it the launch target. `name` is the
 *  host's own name for itself when it told us (6-digit code). */
export function rememberHost(
  book: HostBook,
  link: { url: string; deviceId: string },
  now: number,
  name = ''
): HostBook {
  const existing = book.hosts.find((host) => host.url === link.url);
  const entry: PairedHost = {
    url: link.url,
    deviceId: link.deviceId,
    name: name.trim().slice(0, 80) || existing?.name || defaultHostName(link),
    lastOpenedAt: now,
  };
  const hosts = [entry, ...book.hosts.filter((host) => host.url !== link.url)].slice(0, MAX_SAVED_HOSTS);
  return { hosts, last: link.url };
}

export function forgetHost(book: HostBook, url: string): HostBook {
  const hosts = book.hosts.filter((host) => host.url !== url);
  return { hosts, last: book.last === url ? '' : book.last };
}

/** How long a launch waits for the relays to say which PCs are online. */
export const PRESENCE_TIMEOUT_MS = 3_000;

export interface FetchPresenceOptions {
  /** Origin of the host to await before returning; other origins run in the
   *  background and report through `onUpdate` as they settle. */
  priorityUrl?: string;
  onUpdate?: (online: Map<string, boolean>) => void;
}

/** Which saved hosts have their PC connected to the relay right now, by host
 *  URL: one request per relay origin. A relay that cannot answer (offline,
 *  too old, throttled) leaves its hosts out — unknown, not offline. Mirrors
 *  apps/desktop/src/main/remote-hosts.ts `fetchHostPresence`. */
export async function fetchHostPresence(
  hosts: PairedHost[],
  doFetch: typeof fetch = fetch,
  options?: FetchPresenceOptions
): Promise<Map<string, boolean>> {
  const byOrigin = new Map<string, PairedHost[]>();
  for (const host of hosts) {
    const origin = new URL(host.url).origin;
    byOrigin.set(origin, [...(byOrigin.get(origin) ?? []), host]);
  }
  const online = new Map<string, boolean>();
  const probeOrigin = async (origin: string, group: PairedHost[]): Promise<void> => {
    try {
      const response = await doFetch(`${origin}/pair-code/presence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: group.map((host) => host.deviceId) }),
        signal: AbortSignal.timeout(PRESENCE_TIMEOUT_MS),
      });
      if (!response.ok) return;
      const body = (await response.json()) as { online?: unknown };
      if (!body.online || typeof body.online !== 'object') return;
      const states = body.online as Record<string, unknown>;
      for (const host of group) online.set(host.url, states[host.deviceId] === true);
      options?.onUpdate?.(new Map(online));
    } catch {
      /* unreachable relay: state unknown */
    }
  };
  let priorityOrigin = '';
  if (options?.priorityUrl) {
    try {
      const candidate = new URL(options.priorityUrl).origin;
      if (byOrigin.has(candidate)) priorityOrigin = candidate;
    } catch {
      /* invalid priority URL: await all origins */
    }
  }
  const priorityGroup = priorityOrigin ? byOrigin.get(priorityOrigin) : undefined;
  if (priorityOrigin && priorityGroup) {
    const priorityTask = probeOrigin(priorityOrigin, priorityGroup);
    for (const [origin, group] of byOrigin) {
      if (origin !== priorityOrigin) void probeOrigin(origin, group);
    }
    await priorityTask;
    return new Map(online);
  }
  await Promise.all([...byOrigin].map(([origin, group]) => probeOrigin(origin, group)));
  return new Map(online);
}

/** The PC to open at launch, or '' for the saved-PC list. A single saved PC
 *  opens at once, as always (no network wait). With more than one, the last
 *  PC opens unless its relay says it is offline — then the list is the first
 *  screen, so an offline PC never holds the app on an endless load while
 *  another one is up. A relay that cannot answer keeps the last PC. */
export async function launchTarget(
  book: HostBook,
  presence: (targetUrl?: string) => Promise<Map<string, boolean>>
): Promise<string> {
  if (!book.last) return '';
  if (book.hosts.length < 2) return book.last;
  return (await presence(book.last)).get(book.last) === false ? '' : book.last;
}

/** Tolerant load: anything unexpected in storage yields an empty book. */
export function readHostBook(raw: string | null | undefined): HostBook {
  try {
    const parsed = JSON.parse(raw || '') as { hosts?: unknown; last?: unknown };
    const hosts: PairedHost[] = [];
    for (const item of Array.isArray(parsed.hosts) ? parsed.hosts : []) {
      const link = parsePairingLink((item as { url?: unknown })?.url);
      if (!link || hosts.some((host) => host.url === link.url)) continue;
      const name = (item as { name?: unknown }).name;
      hosts.push({
        ...link,
        name: typeof name === 'string' && name ? name.slice(0, 80) : defaultHostName(link),
        lastOpenedAt: Number((item as { lastOpenedAt?: unknown }).lastOpenedAt) || 0,
      });
    }
    const last = typeof parsed.last === 'string' && hosts.some((host) => host.url === parsed.last) ? parsed.last : '';
    return { hosts: hosts.slice(0, MAX_SAVED_HOSTS), last };
  } catch {
    return emptyHostBook();
  }
}

/** Build-time override (scripts/build-web.mjs, MIXDOG_MOBILE_RELAY_ORIGIN) for
 *  verification builds that pair against a staging relay. */
declare const __MIXDOG_RELAY_ORIGIN__: string | undefined;

/** The relay every install dials unless told otherwise; where a 6-digit code
 *  typed on a fresh phone is redeemed. */
export const DEFAULT_RELAY_ORIGIN =
  typeof __MIXDOG_RELAY_ORIGIN__ === 'string' && __MIXDOG_RELAY_ORIGIN__
    ? __MIXDOG_RELAY_ORIGIN__
    : 'https://192-255-139-161.sslip.io';

/** The six digits in what was typed (`482·917`, `482 917`), or null. */
export function parseCodeInput(text: unknown): string | null {
  const digits = String(text ?? '').replace(/[\s·.-]/gu, '');
  return /^\d{6}$/u.test(digits) ? digits : null;
}

export type RedeemResult =
  | { ok: true; link: { url: string; deviceId: string }; name: string; ticket: string }
  | { ok: false; reason: 'invalid' | 'rate-limited' | 'outdated' | 'network'; retryAfter?: number };

/** Redeems a code at the relay. A right code answers once with the host's
 *  route and a one-time ticket; the host still has to approve the claim. A relay
 *  that does not know the endpoint answers without our JSON: "outdated". */
export async function redeemCode(
  relayOrigin: string,
  code: string,
  doFetch: typeof fetch = fetch
): Promise<RedeemResult> {
  let response: Response;
  try {
    response = await doFetch(`${relayOrigin}/pair-code/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
      // A stalled relay is a network failure, not an endless spinner.
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return { ok: false, reason: 'network' };
  }
  let body: { status?: unknown; deviceId?: unknown; ticket?: unknown; name?: unknown; retryAfter?: unknown } = {};
  try {
    body = (await response.json()) as typeof body;
  } catch {
    /* not our JSON */
  }
  if (response.status === 200 && typeof body.deviceId === 'string' && typeof body.ticket === 'string') {
    const link = parsePairingLink(`${relayOrigin}/d/${body.deviceId}/`);
    if (link) return { ok: true, link, name: typeof body.name === 'string' ? body.name : '', ticket: body.ticket };
  }
  if (response.status === 429) return { ok: false, reason: 'rate-limited', retryAfter: Number(body.retryAfter) || 60 };
  if (response.status === 404 && body.status === 'invalid-code') return { ok: false, reason: 'invalid' };
  return { ok: false, reason: 'outdated' };
}

export const MAX_CODE_RELAY_ORIGINS = 3;

function parseAllowedRelayOrigin(text: unknown): string | null {
  let url: URL;
  try {
    url = new URL(String(text ?? '').trim());
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) return null;
  if (url.username || url.password) return null;
  return url.origin;
}

/** Origin of a scanned relay install/connect page (`<relay>/app` or `<relay>/connect`), or null. */
export function installPageRelayOrigin(text: unknown): string | null {
  let url: URL;
  try {
    url = new URL(String(text ?? '').trim());
  } catch {
    return null;
  }
  const origin = parseAllowedRelayOrigin(url.href);
  if (!origin) return null;
  return /^\/(?:app|connect)\/?$/u.test(url.pathname) ? origin : null;
}

/** Ordered, deduplicated relay origins to try when redeeming a 6-digit code:
 *  a just-scanned relay hint first, then saved PC relays (most recent first).
 *  The upstream default relay is only tried when neither exists (fresh phone),
 *  so a failing own relay never sends the code to it; a build-time injected
 *  relay is the user's own and stays as a last fallback. */
export function codeRelayOrigins(book: HostBook, hintOrigin?: string | null): string[] {
  const out: string[] = [];
  const add = (candidate: unknown): void => {
    if (out.length >= MAX_CODE_RELAY_ORIGINS) return;
    const origin = parseAllowedRelayOrigin(candidate);
    if (origin && !out.includes(origin)) out.push(origin);
  };
  add(hintOrigin);
  for (const host of book.hosts) add(host.url);
  const injected = typeof __MIXDOG_RELAY_ORIGIN__ === 'string' && __MIXDOG_RELAY_ORIGIN__ !== '';
  if (out.length === 0 || injected) add(DEFAULT_RELAY_ORIGIN);
  return out;
}

const FAILURE_RANK: Record<Extract<RedeemResult, { ok: false }>['reason'], number> = {
  network: 0,
  outdated: 1,
  invalid: 2,
  'rate-limited': 3,
};

export async function redeemCodeAt(
  origins: readonly string[],
  code: string,
  doFetch: typeof fetch = fetch
): Promise<RedeemResult> {
  const candidates = origins.length > 0 ? origins : [DEFAULT_RELAY_ORIGIN];
  let bestFailure: Extract<RedeemResult, { ok: false }> = { ok: false, reason: 'network' };
  for (const origin of candidates) {
    const result = await redeemCode(origin, code, doFetch);
    if (result.ok) return result;
    if (FAILURE_RANK[result.reason] > FAILURE_RANK[bestFailure.reason]) bestFailure = result;
  }
  return bestFailure;
}

/** The pairing link inside a scanned QR payload or pasted text (the desktop
 *  may wrap it in whitespace or a sentence). */
export function extractPairingLink(text: string): { url: string; deviceId: string } | null {
  const direct = parsePairingLink(text);
  if (direct) return direct;
  for (const token of String(text).split(/\s+/u)) {
    const link = parsePairingLink(token);
    if (link) return link;
  }
  return null;
}
