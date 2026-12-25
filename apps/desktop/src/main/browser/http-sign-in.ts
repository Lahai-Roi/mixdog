import type { WebContents } from 'electron';

import { isLoopbackHostname } from './url-policy';

/** What Electron gives a login handler; without a name and password the request goes on refused. */
type Answer = (username?: string, password?: string) => void;

/** What a person is told of who asks. */
export interface HttpSignInPrompt {
  /** The server (or proxy) asking. */
  host: string;
  /** The name and password given before were refused. */
  refused?: boolean;
  /** The password would cross the network readable. */
  plain?: boolean;
  /** Not the site: the proxy the connection goes through. */
  proxy?: boolean;
}

interface HttpSignInRequest {
  id: string;
  /** What asks: requests of one page for the same place are one prompt. */
  place: string;
  prompt: HttpSignInPrompt;
  /** The page itself waits for the answer. */
  main: boolean;
  waiting: Array<{ url: string; answer: Answer }>;
}

const urlOf = (url: string): URL | null => (URL.canParse(url) ? new URL(url) : null);

/**
 * Servers that ask for a name and password over HTTP itself (routers, NAS
 * boxes) instead of on a page. Electron refuses them all unless someone
 * answers: here a person is asked, in the pane or on a phone, for the page
 * itself and what it loads from its own origin. A page the agent moved last
 * gets the refusal, as it always did: nobody may be there to answer it. So does
 * what a page keeps loading from a place the person declined, until it is
 * loaded anew.
 */
export function createBrowserHttpSignIns(agentMoved: (guest: WebContents) => boolean) {
  const asking = new WeakMap<WebContents, HttpSignInRequest[]>();
  const declined = new WeakMap<WebContents, Set<string>>();
  let serial = 0;

  /** What the page no longer waits for goes unanswered. */
  function withdraw(guest: WebContents, gone: (request: HttpSignInRequest) => boolean): void {
    const queue = asking.get(guest) ?? [];
    asking.set(
      guest,
      queue.filter((request) => !gone(request))
    );
    for (const request of queue.filter(gone)) for (const { answer } of request.waiting) answer();
  }

  function ask(
    guest: WebContents,
    place: string,
    prompt: HttpSignInPrompt,
    main: boolean,
    request: HttpSignInRequest['waiting'][number]
  ): void {
    const queue = asking.get(guest) ?? [];
    const same = queue.find((other) => other.place === place);
    if (same) {
      same.main ||= main;
      if (prompt.refused) same.prompt = prompt;
      same.waiting.push(request);
      return;
    }
    asking.set(guest, [...queue, { id: `sign_in_${++serial}`, place, prompt, main, waiting: [request] }]);
  }

  return {
    watch(guest: WebContents): void {
      guest.on('login', (event, details, server, answer) => {
        const url = urlOf(details.url);
        // Electron tells both (LoginHandler), its types do not.
        const { isMainFrame, firstAuthAttempt } = details as { isMainFrame?: boolean; firstAuthAttempt?: boolean };
        const main = isMainFrame === true;
        if (!url || agentMoved(guest) || !(main || url.origin === urlOf(guest.getURL())?.origin)) return;
        const place = JSON.stringify([server.isProxy, server.host, server.port, server.scheme, server.realm]);
        if (!main && declined.get(guest)?.has(place)) return;
        event.preventDefault();
        const readable = url.protocol === 'http:' && server.scheme === 'basic' && !isLoopbackHostname(url.hostname);
        const prompt = {
          host: server.isProxy ? `${server.host}:${server.port}` : url.host,
          ...(firstAuthAttempt === false ? { refused: true } : {}),
          ...(server.isProxy ? { proxy: true } : readable ? { plain: true } : {}),
        };
        ask(guest, place, prompt, main, { url: details.url, answer });
      });
      guest.on('did-start-navigation', (details) => {
        if (!details.isMainFrame || details.isSameDocument) return;
        declined.delete(guest);
        withdraw(guest, () => true);
      });
      // The person stopped the page that waited: its navigation is over without another one.
      guest.on('did-stop-loading', () => withdraw(guest, (request) => request.main));
    },
    /** A request of the page failed, as one the page gave up on does: it waits for no answer any more. */
    failed(guest: WebContents, url: string): void {
      const request = asking.get(guest)?.find(({ waiting }) => waiting.some((one) => one.url === url));
      if (!request) return;
      const [given] = request.waiting.splice(
        request.waiting.findIndex((one) => one.url === url),
        1
      );
      given.answer();
      withdraw(guest, ({ waiting }) => waiting.length === 0);
    },
    /** The prompt the pane offers for a page, oldest first. */
    pending(guest: WebContents): { id: string; prompt: HttpSignInPrompt } | undefined {
      const first = asking.get(guest)?.[0];
      return first && { id: first.id, prompt: first.prompt };
    },
    /** A person's answer to the prompt `id`: the name and password, or none to go on without. False when that
     *  prompt is no longer the one shown. */
    answer(guest: WebContents, id: string, given?: { username: string; password: string }): boolean {
      const [first, ...rest] = asking.get(guest) ?? [];
      if (first?.id !== id) return false;
      asking.set(guest, rest);
      if (!given) declined.set(guest, (declined.get(guest) ?? new Set()).add(first.place));
      for (const { answer } of first.waiting) given ? answer(given.username, given.password) : answer();
      return true;
    },
  };
}

export type BrowserHttpSignIns = ReturnType<typeof createBrowserHttpSignIns>;
