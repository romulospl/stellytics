// Tracking script logic, kept apart from the entry point (index.ts) for the tests.
// It uses no cookie and no identifier: Umami computes the session from the IP
// truncated by the gateway and the User-Agent. The only thing it ever stores in
// the browser is the visitor's own choice (CHOICE_KEY), and only after they make one.

// Path of the events endpoint on the gateway. Neutral on purpose (see #23).
export const EVENT_PATH = "/e";

// Path of the request to erase this browser's visits of the day (decision 0021).
export const ERASE_PATH = "/x";

// Path of the JS execution proof challenge (#25).
export const CHALLENGE_PATH = "/c";

// The challenge is valid for 10 minutes on the gateway; the script requests another before that.
export const CHALLENGE_REFRESH_MS = 5 * 60_000;

// Attempt limit for the proof. With the default difficulty (12 bits), the average
// is 4 thousand; going past the limit points to a misconfigured gateway, and the
// event is lost.
const MAX_ATTEMPTS = 1 << 22;

// Wait before sending the page view of an SPA navigation, so the new page's
// title is already in the document (same delay as the Umami script).
export const NAVIGATION_DELAY_MS = 300;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// localStorage key of the visitor's choice: "in" or "out", never an identifier.
// Written only by optIn() and optOut(), so that a refusal lasts (RFP 3.2).
export const CHOICE_KEY = "stellytics.choice";

type Choice = "in" | "out";

// Global Privacy Control: the browser already says the visitor refuses.
function globalPrivacyControl(): boolean {
  return (navigator as { globalPrivacyControl?: unknown }).globalPrivacyControl === true;
}

// Storage may be blocked or full; the choice then lasts until the page is left.
function readChoice(): Choice | null {
  try {
    const value = localStorage.getItem(CHOICE_KEY);
    return value === "in" || value === "out" ? value : null;
  } catch {
    return null;
  }
}

function storeChoice(choice: Choice): void {
  try {
    localStorage.setItem(CHOICE_KEY, choice);
  } catch {
    // See readChoice.
  }
}

// The gateway's answer on GET /c: the challenge of the proof and, when asked,
// whether the visitor's country asks for consent (decision 0022).
interface Challenge {
  t: string;
  d: number;
  o?: 0 | 1;
}

// JS execution proof: the challenge token and the nonce that solves it.
export interface Proof {
  t: string;
  n: string;
}

// Payload in the format of Umami's /api/send, which the gateway validates and relays.
// The p field (the proof) stays at the gateway.
export interface EventPayload {
  type: "event";
  p: Proof;
  payload: {
    website: string;
    hostname: string;
    url: string;
    referrer: string;
    title: string;
    screen: string;
    // Custom event (#50); absent in the page view.
    name?: string;
    data?: Record<string, EventValue>;
  };
}

// Values accepted in the properties of a custom event.
export type EventValue = string | number | boolean;

// Same limits as the gateway (services/ingest-web/internal/relay). The gateway
// is the authority; this only avoids sending what it would reject.
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,49}$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const MAX_DATA_KEYS = 10;
const MAX_DATA_STRING = 100;

// Validates the name and properties of a custom event. Returns the clean
// properties, or null if anything is outside the contract (the event is then not sent).
export function validateCustomEvent(name: unknown, data?: unknown): Record<string, EventValue> | null {
  if (typeof name !== "string" || !NAME.test(name)) return null;
  const out: Record<string, EventValue> = {};
  if (data === undefined || data === null) return out;
  if (typeof data !== "object" || Array.isArray(data)) return null;
  const entries = Object.entries(data);
  if (entries.length > MAX_DATA_KEYS) return null;
  for (const [key, value] of entries) {
    if (!KEY.test(key)) return null;
    const okString = typeof value === "string" && new TextEncoder().encode(value).length <= MAX_DATA_STRING;
    const okNumber = typeof value === "number" && Number.isFinite(value);
    if (!okString && !okNumber && typeof value !== "boolean") return null;
    out[key] = value as EventValue;
  }
  return out;
}

// Public API of the script, at window.stellytics.
export interface StellyticsApi {
  event(name: string, data?: Record<string, EventValue>): void;
  wallets(kit: unknown, types: unknown): () => void;
  optOut(): void;
  optIn(): void;
  allowed(): boolean;
  needsConsent(): Promise<boolean>;
}

// Generic wallet module ID (freighter, albedo...). Same charset as the gateway's
// property keys and at most 32 characters: a Stellar address (56) or hash (64)
// never passes, nor does 40-character hex (EVM format).
const WALLET_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

// Reads the id from WALLET_SELECTED. Format from the kit's documentation (checked
// on 15 November 2026): { eventType, payload: { id } }. Only the id leaves; the rest is ignored.
export function walletId(event: unknown): string | null {
  const payload = (event as { payload?: { id?: unknown } } | null | undefined)?.payload;
  const id = payload?.id;
  return typeof id === "string" && WALLET_ID.test(id) ? id : null;
}

// Path and SPA route. The query string never leaves the page: it may hold
// personal data, and campaign parameters (utm_*) are outside what audience
// measurement without consent allows (docs/privacy.md, section 8).
export function pageUrl(location: Location | URL): string {
  return location.pathname + hashRoute(location.hash);
}

// SPA route in the fragment (#/route or #!/route), without query; anchors (#section)
// and fragments that are not a route (e.g. #access_token=...) are not sent.
function hashRoute(hash: string): string {
  const match = /^#!?(\/[^?#]*)/.exec(hash);
  return match ? `#${match[1]}` : "";
}

// Only the site the visitor came from (scheme and host), never the page; empty
// when it is this same site.
export function cleanReferrer(referrer: string, hostname: string): string {
  if (!referrer) return "";
  try {
    const url = new URL(referrer);
    if (url.hostname === hostname) return "";
    return url.host ? `${url.protocol}//${url.host}` : "";
  } catch {
    return "";
  }
}

// Counts the leading zero bits of the hash.
export function leadingZeroBits(hash: Uint8Array): number {
  let n = 0;
  for (const byte of hash) {
    if (byte !== 0) return n + Math.clz32(byte) - 24;
    n += 8;
  }
  return n;
}

// Finds the nonce such that SHA-256(token + ":" + nonce) starts with `bits` zero bits.
export async function solve(token: string, bits: number): Promise<string | null> {
  const encoder = new TextEncoder();
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const nonce = String(i);
    const hash = await crypto.subtle.digest("SHA-256", encoder.encode(`${token}:${nonce}`));
    if (leadingZeroBits(new Uint8Array(hash)) >= bits) return nonce;
  }
  return null;
}

// Requests the challenge from the gateway; null without an answer.
async function fetchChallenge(url: string): Promise<Challenge | null> {
  try {
    const response = await fetch(url, { credentials: "omit" });
    return response.ok ? ((await response.json()) as Challenge) : null;
  } catch {
    return null;
  }
}

// Solves the challenge. Without crypto.subtle (page not on HTTPS) or without a
// gateway response, returns null and no events are sent.
async function prove(challenge: Challenge | null): Promise<Proof | null> {
  if (!challenge) return null;
  try {
    const n = await solve(challenge.t, challenge.d);
    return n === null ? null : { t: challenge.t, n };
  } catch {
    return null;
  }
}

// Starts tracking. Returns a function that undoes the hooks (used in the tests).
export function start(script: HTMLScriptElement | null): () => void {
  const website = script?.dataset.site ?? "";
  if (!script?.src || !UUID.test(website)) return () => {};
  const endpoint = new URL(EVENT_PATH, script.src).href;
  const eraseEndpoint = new URL(ERASE_PATH, script.src).href;

  // Whether this browser may be measured. With data-consent on the tag, only
  // after optIn(); without it, until optOut(). Global Privacy Control always
  // wins. The stored choice is read every time, because another tab may change it.
  // Any value of data-consent asks for consent, so a typo never measures by
  // mistake. With "auto" the gateway says whether the visitor's country needs
  // it (decision 0022); until it answers, and if it never does, it does.
  const auto = script.dataset.consent === "auto";
  let consentFirst = script.dataset.consent !== undefined;
  let answered = false;
  let choice: Choice | null = null;
  const currentChoice = () => readChoice() ?? choice;
  const chosen = () => {
    const current = currentChoice();
    return current === "in" || (current === null && !consentFirst);
  };
  const allowed = () => !globalPrivacyControl() && chosen();
  // The country matters only to whoever has not chosen.
  const undecided = () => auto && !answered && !globalPrivacyControl() && currentChoice() === null;

  // One challenge per page load, renewed on pages left open for a long time.
  const challengeUrl = new URL(`${CHALLENGE_PATH}?s=${website}${auto ? "&o=1" : ""}`, script.src).href;
  let challenge: Promise<Challenge | null> | undefined;
  let challengeAt = 0;
  const getChallenge = () => {
    if (!challenge || Date.now() - challengeAt > CHALLENGE_REFRESH_MS) {
      challengeAt = Date.now();
      proof = undefined;
      challenge = fetchChallenge(challengeUrl).then((c) => {
        // Failed? Forget the result, and the next event tries again.
        if (!c) challenge = undefined;
        else if (auto) {
          answered = true;
          consentFirst = c.o !== 0;
        }
        return c;
      });
    }
    return challenge;
  };
  // Solved only when there is something to send: a visitor who still has to
  // accept spends nothing on it.
  let proof: Promise<Proof | null> | undefined;
  const getProof = () => {
    const current = getChallenge();
    proof ??= current.then(prove).then((p) => {
      if (!p) proof = challenge = undefined;
      return p;
    });
    return proof;
  };
  // Waits for the country, when it matters.
  const decided = async () => {
    if (undecided()) await getChallenge();
  };

  const send = (url: string, referrer: string, custom?: { name: string; data: Record<string, EventValue> }) => {
    if (!allowed() && !undecided()) return;
    // The payload is read now (title, URL), before waiting for the country and the proof.
    const payload: EventPayload["payload"] = {
      website,
      hostname: location.hostname,
      url,
      referrer,
      title: document.title,
      screen: `${screen.width}x${screen.height}`,
    };
    if (custom) {
      payload.name = custom.name;
      if (Object.keys(custom.data).length > 0) payload.data = custom.data;
    }
    const ready = undecided() ? decided().then(() => (allowed() ? getProof() : null)) : getProof();
    ready.then((p) => {
      // The visitor may have refused while the proof was being solved.
      if (!p || !allowed()) return;
      const body: EventPayload = { type: "event", p, payload };
      // text/plain avoids the CORS preflight; the gateway reads the body as JSON.
      return fetch(endpoint, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "Content-Type": "text/plain" },
        credentials: "omit",
        keepalive: true,
      });
    }).catch(() => {});
  };

  // Asks the gateway to erase what this browser sent today. It carries the
  // site ID and the proof and nothing about the visitor: the gateway finds the
  // visits by the same truncated IP and User-Agent the events came with.
  const erase = () => {
    getProof().then((p) => {
      // The visitor may have accepted again meanwhile (a consent tool that
      // calls optOut() and then optIn() on every page): nothing to erase then.
      if (!p || chosen()) return;
      return fetch(eraseEndpoint, {
        method: "POST",
        body: JSON.stringify({ website, p }),
        headers: { "Content-Type": "text/plain" },
        credentials: "omit",
        keepalive: true,
      });
    }).catch(() => {});
  };

  let current = pageUrl(location);
  let referrer = cleanReferrer(document.referrer, location.hostname);
  // Whether the current page was counted, so that optIn() counts it once.
  let counted = false;
  const view = () => {
    counted = allowed() || undecided();
    if (undecided()) {
      // Not counted after all if the country asks for consent first.
      decided().then(() => {
        if (!allowed()) counted = false;
      });
    }
    send(current, referrer);
  };

  // window.stellytics.event(name, properties): custom event on the current page.
  // A name or properties outside the contract are silently ignored. Never pass
  // personal data, a wallet address or a transaction hash in the properties.
  const api: StellyticsApi = {
    event(name, data) {
      const clean = validateCustomEvent(name, data);
      if (!clean) return;
      send(pageUrl(location), "", { name, data: clean });
    },
    wallets: () => () => {},
    // The visitor's choice, for the site's privacy page or consent banner. It
    // lasts across pages of the same origin. allowed() tells the current state.
    // Refusing also asks for the erasure of today's visits, once: a browser
    // that was not being counted (already refused, consent never given, or
    // Global Privacy Control on) has nothing to erase and sends nothing.
    optOut() {
      const counting = allowed();
      const country = undecided() ? getChallenge() : null;
      choice = "out";
      storeChoice(choice);
      if (counting) erase();
      // Refused before the country was known: it was being counted only if the
      // country needs no consent.
      else if (country) {
        country.then((c) => {
          if (c?.o === 0) erase();
        });
      }
    },
    optIn() {
      choice = "in";
      storeChoice(choice);
      if (!counted) view();
    },
    allowed,
    // For the site's consent banner: whether to ask this visitor now. False
    // without data-consent, after a choice and with Global Privacy Control on.
    async needsConsent() {
      await decided();
      return consentFirst && currentChoice() === null && !globalPrivacyControl();
    },
  };
  // window.stellytics.wallets(kit, KitEventType) (opt-in, #50): the tenant calls it once,
  // passing the kit and the enum. Subscribes only to WALLET_SELECTED and DISCONNECT,
  // never STATE_UPDATED (it carries the address). Sends only the event name and the
  // module id. Idempotent per kit; returns the function that cancels. Never throws.
  const subscriptions = new WeakMap<object, () => void>();
  const noop = () => {};
  api.wallets = (kit, types) => {
    try {
      if ((typeof kit !== "object" && typeof kit !== "function") || kit === null) return noop;
      const existing = subscriptions.get(kit);
      if (existing) return existing;
      const on = (kit as { on?: unknown }).on;
      const t = types as { WALLET_SELECTED?: unknown; DISCONNECT?: unknown } | null | undefined;
      const selected = t?.WALLET_SELECTED;
      const disconnect = t?.DISCONNECT;
      if (typeof on !== "function" || typeof selected !== "string" || typeof disconnect !== "string") return noop;
      if (selected === disconnect) return noop;
      // After cancelling, old handlers still alive (the kit may not have
      // unsubscribed, if `on` returned no function) send nothing more.
      let cancelled = false;
      const subscribe = (type: string, handler: (event: unknown) => void): (() => void) => {
        const off: unknown = on.call(kit, type, (event: unknown) => {
          if (cancelled) return;
          try {
            handler(event);
          } catch {
            // An event failure must not affect the tenant's page.
          }
        });
        return typeof off === "function" ? (off as () => void) : noop;
      };
      // The kit (checked in 2.8.0) fires WALLET_SELECTED inside `on` itself,
      // with the wallet it remembers in the browser. That is not a user choice:
      // without this filter, every visit from someone who already connected
      // would count as a selection (#50, v1.5.0). Only notices after
      // subscribing are sent.
      let subscribing = true;
      const offSelected = subscribe(selected, (event) => {
        if (subscribing) return;
        const id = walletId(event);
        if (id) api.event("wallet_selected", { wallet: id });
      });
      subscribing = false;
      let offDisconnect = noop;
      try {
        offDisconnect = subscribe(disconnect, () => api.event("wallet_disconnected"));
      } catch {
        cancelled = true;
        try {
          offSelected();
        } catch {
          // Already failed; just make sure the old handler sends nothing more.
        }
        return noop;
      }
      const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        subscriptions.delete(kit);
        for (const off of [offSelected, offDisconnect]) {
          try {
            off();
          } catch {
            // Cancelling twice or with a broken kit must not throw.
          }
        }
      };
      subscriptions.set(kit, cancel);
      return cancel;
    } catch {
      return noop;
    }
  };
  (window as unknown as { stellytics?: StellyticsApi }).stellytics = api;

  view();

  // SPA navigation: one page view per route change, with the site itself as the referrer.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onNavigate = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const next = pageUrl(location);
      if (next === current) return;
      current = next;
      referrer = location.origin;
      view();
    }, NAVIGATION_DELAY_MS);
  };

  const { pushState, replaceState } = history;
  for (const [method, original] of [["pushState", pushState], ["replaceState", replaceState]] as const) {
    history[method] = function (this: History, ...args: Parameters<History["pushState"]>) {
      const result = original.apply(this, args);
      onNavigate();
      return result;
    };
  }
  addEventListener("popstate", onNavigate);
  addEventListener("hashchange", onNavigate);

  return () => {
    delete (window as unknown as { stellytics?: StellyticsApi }).stellytics;
    clearTimeout(timer);
    history.pushState = pushState;
    history.replaceState = replaceState;
    removeEventListener("popstate", onNavigate);
    removeEventListener("hashchange", onNavigate);
  };
}
