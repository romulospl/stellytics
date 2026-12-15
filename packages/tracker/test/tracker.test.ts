import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  CHOICE_KEY,
  cleanReferrer,
  leadingZeroBits,
  NAVIGATION_DELAY_MS,
  pageUrl,
  solve,
  start,
  validateCustomEvent,
  type EventPayload,
} from "../src/tracker.ts";

const SITE = "6f1c2b9e-4a3d-4c1e-9b7a-2d5e8f0a1b3c";

function script(attrs: Record<string, string>): HTMLScriptElement {
  const el = document.createElement("script");
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
  return el;
}

const TOKEN = "dGVzdC10b2tlbi13aXRoLTMyLWJ5dGVzLWluLWxlbmd0aA";
const BITS = 6;

// Fake gateway: GET /c returns the challenge; POST /e accepts the event and
// POST /x the erasure request.
function gateway(challenge: Response | (() => Response) = () => Response.json({ t: TOKEN, d: BITS })) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") return new Response(null, { status: 204 });
    return typeof challenge === "function" ? challenge() : challenge;
  });
}

function postsTo(fetchMock: ReturnType<typeof gateway>, path: string): [string, RequestInit][] {
  return fetchMock.mock.calls.filter(([url, init]) => init?.method === "POST" && new URL(url).pathname === path) as [string, RequestInit][];
}

// Events sent.
function posts(fetchMock: ReturnType<typeof gateway>): [string, RequestInit][] {
  return postsTo(fetchMock, "/e");
}

// Erasure requests sent.
function erasures(fetchMock: ReturnType<typeof gateway>): [string, RequestInit][] {
  return postsTo(fetchMock, "/x");
}

function sent(fetchMock: ReturnType<typeof gateway>): EventPayload[] {
  return posts(fetchMock).map(([, init]) => JSON.parse(init.body as string));
}

function sha256(text: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(text).digest());
}

describe("pageUrl", () => {
  it("drops the whole query string, campaign parameters included", () => {
    expect(pageUrl(new URL("https://a.example/docs?email=x@y.z&utm_source=news&token=1"))).toBe("/docs");
    expect(pageUrl(new URL("https://a.example/docs?q=1#sec"))).toBe("/docs");
  });

  it("keeps SPA routes in the fragment, without query", () => {
    expect(pageUrl(new URL("https://a.example/?utm_source=x#/account/1?token=2"))).toBe("/#/account/1");
    expect(pageUrl(new URL("https://a.example/#!/docs"))).toBe("/#/docs");
    expect(pageUrl(new URL("https://a.example/app#access_token=abc"))).toBe("/app");
  });
});

describe("cleanReferrer", () => {
  it("keeps only the site, never the page", () => {
    expect(cleanReferrer("https://ref.example/p?q=1#x", "a.example")).toBe("https://ref.example");
    expect(cleanReferrer("http://ref.example:8080/p", "a.example")).toBe("http://ref.example:8080");
    expect(cleanReferrer("android-app://com.example.mail/x", "a.example")).toBe("android-app://com.example.mail");
  });

  it("ignores the site itself and invalid values", () => {
    expect(cleanReferrer("https://a.example/other", "a.example")).toBe("");
    expect(cleanReferrer("not a url", "a.example")).toBe("");
    expect(cleanReferrer("", "a.example")).toBe("");
    expect(cleanReferrer("about:client", "a.example")).toBe("");
  });
});

describe("JS execution proof", () => {
  it("counts the leading zero bits", () => {
    expect(leadingZeroBits(new Uint8Array([0x80]))).toBe(0);
    expect(leadingZeroBits(new Uint8Array([0x01]))).toBe(7);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x10]))).toBe(11);
    expect(leadingZeroBits(new Uint8Array([0x00, 0x00]))).toBe(16);
  });

  it("finds a nonce with the requested difficulty", async () => {
    const nonce = await solve(TOKEN, 10);
    expect(nonce).toMatch(/^\d+$/);
    expect(leadingZeroBits(sha256(`${TOKEN}:${nonce}`))).toBeGreaterThanOrEqual(10);
  });
});

describe("start", () => {
  const SRC = "https://in.example/s/v1.1.0/n.js";
  let fetchMock: ReturnType<typeof gateway>;
  let stop = () => {};

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fetchMock = gateway();
    vi.stubGlobal("fetch", fetchMock);
    history.replaceState(null, "", "/home?utm_campaign=launch&email=x@y.z");
    document.title = "Home";
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("solves the challenge and sends the page view to the gateway the script came from", async () => {
    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));

    const [challengeUrl, challengeInit] = fetchMock.mock.calls[0]!;
    expect(challengeUrl).toBe(`https://in.example/c?s=${SITE}`);
    expect(challengeInit).toMatchObject({ credentials: "omit" });

    const [url, init] = posts(fetchMock)[0]!;
    expect(url).toBe("https://in.example/e");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", keepalive: true });
    const event = sent(fetchMock)[0]!;
    expect(event.payload).toEqual({
      website: SITE,
      hostname: location.hostname,
      url: "/home",
      referrer: "",
      title: "Home",
      screen: `${screen.width}x${screen.height}`,
    });
    expect(event.p.t).toBe(TOKEN);
    expect(leadingZeroBits(sha256(`${TOKEN}:${event.p.n}`))).toBeGreaterThanOrEqual(BITS);
  });

  it("window.stellytics.event sends a custom event with name and properties", async () => {
    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    const api = (window as unknown as { stellytics: { event: (n: string, d?: object) => void } }).stellytics;
    api.event("signup_clicked", { plan: "pro", seats: 3, trial: true });
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
    const event = sent(fetchMock)[1]!;
    expect(event.payload).toMatchObject({
      website: SITE,
      url: "/home",
      name: "signup_clicked",
      data: { plan: "pro", seats: 3, trial: true },
    });
    // The page view carries no name or data.
    expect(sent(fetchMock)[0]!.payload).not.toHaveProperty("name");
  });

  it("window.stellytics.event ignores an event outside the contract and is gone on stop", async () => {
    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    const w = window as unknown as { stellytics?: { event: (n: string, d?: object) => void } };
    w.stellytics!.event("invalid name");
    w.stellytics!.event("ok", { nested: { a: 1 } });
    await vi.advanceTimersByTimeAsync(50);
    expect(posts(fetchMock)).toHaveLength(1);
    stop();
    expect(w.stellytics).toBeUndefined();
  });

  describe("window.stellytics.wallets (fake kit)", () => {
    const Types = { STATE_UPDATED: "STATE_UPDATE", WALLET_SELECTED: "WALLET_SELECTED", DISCONNECT: "DISCONNECT" };
    const ADDRESS = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

    // Fake kit shaped like the documentation: on(type, handler) returns the cancel function.
    function fakeKit() {
      const handlers = new Map<string, Set<(e: unknown) => void>>();
      const unsub = vi.fn();
      const on = vi.fn((type: string, handler: (e: unknown) => void) => {
        if (!handlers.has(type)) handlers.set(type, new Set());
        handlers.get(type)!.add(handler);
        return () => {
          unsub();
          handlers.get(type)!.delete(handler);
        };
      });
      const emit = (type: string, payload: unknown) =>
        handlers.get(type)?.forEach((h) => h({ eventType: type, payload }));
      return { kit: { on }, on, emit, handlers, unsub };
    }

    const wallets = () =>
      (window as unknown as { stellytics: { wallets: (k: unknown, t: unknown) => () => void } }).stellytics.wallets;

    it("subscribes only to WALLET_SELECTED and DISCONNECT and sends only the module id", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const f = fakeKit();
      wallets()(f.kit, Types);
      expect(f.on.mock.calls.map((c) => c[0]).sort()).toEqual(["DISCONNECT", "WALLET_SELECTED"]);

      f.emit(Types.STATE_UPDATED, { address: ADDRESS, networkPassphrase: "Public Global Stellar Network ; September 2015" });
      f.emit(Types.WALLET_SELECTED, { id: "freighter", address: ADDRESS });
      f.emit(Types.DISCONNECT, {});
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(3));

      const [, selected, disconnected] = sent(fetchMock);
      expect(selected!.payload).toMatchObject({ name: "wallet_selected", data: { wallet: "freighter" } });
      expect(disconnected!.payload.name).toBe("wallet_disconnected");
      expect(disconnected!.payload).not.toHaveProperty("data");
      const all = JSON.stringify(sent(fetchMock));
      expect(all).not.toContain(ADDRESS);
      expect(all).not.toContain("Public Global");
    });

    it("does not count the remembered wallet the kit reports on subscribe (v1.5.0)", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      // Like kit 2.8.0: `on` calls the handler right away, with the current value.
      const f = fakeKit();
      const on = f.kit.on;
      const kit = {
        on: (type: string, handler: (e: unknown) => void) => {
          const off = on(type, handler);
          if (type === Types.WALLET_SELECTED) handler({ eventType: type, payload: { id: "freighter" } });
          return off;
        },
      };
      wallets()(kit, Types);
      await vi.advanceTimersByTimeAsync(50);
      expect(posts(fetchMock)).toHaveLength(1);

      // A choice after subscribing counts as usual.
      f.emit(Types.WALLET_SELECTED, { id: "albedo" });
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
      expect(sent(fetchMock)[1]!.payload).toMatchObject({ name: "wallet_selected", data: { wallet: "albedo" } });
    });

    it("ignores a missing, invalid or address-like id", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const f = fakeKit();
      wallets()(f.kit, Types);
      f.emit(Types.WALLET_SELECTED, { id: undefined });
      f.emit(Types.WALLET_SELECTED, { id: ADDRESS });
      f.emit(Types.WALLET_SELECTED, { id: "a b" });
      f.emit(Types.WALLET_SELECTED, { id: 42 });
      await vi.advanceTimersByTimeAsync(50);
      expect(posts(fetchMock)).toHaveLength(1);
    });

    it("is idempotent per kit and cancelling removes the subscriptions", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const f = fakeKit();
      const cancel = wallets()(f.kit, Types);
      expect(wallets()(f.kit, Types)).toBe(cancel);
      expect(f.on).toHaveBeenCalledTimes(2);
      f.emit(Types.WALLET_SELECTED, { id: "albedo" });
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));

      cancel();
      cancel();
      expect(f.unsub).toHaveBeenCalledTimes(2);
      f.emit(Types.WALLET_SELECTED, { id: "albedo" });
      await vi.advanceTimersByTimeAsync(50);
      expect(posts(fetchMock)).toHaveLength(2);
      // After cancelling, it can subscribe again.
      wallets()(f.kit, Types);
      expect(f.on).toHaveBeenCalledTimes(4);
    });

    it("an invalid kit or enum neither throws nor subscribes", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const w = wallets();
      const boom = { on: () => { throw new Error("broken"); } };
      const f = fakeKit();
      for (const [kit, types] of [
        [undefined, Types], [null, Types], ["x", Types], [{}, Types], [boom, Types],
        [f.kit, undefined], [f.kit, {}], [f.kit, { WALLET_SELECTED: 1, DISCONNECT: 2 }],
        [f.kit, { WALLET_SELECTED: "A", DISCONNECT: "A" }],
      ] as const) {
        expect(() => w(kit, types)()).not.toThrow();
      }
      expect(f.on).not.toHaveBeenCalled();
    });

    it("a failed second subscription undoes the first; a throwing handler does not propagate", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const off = vi.fn();
      let n = 0;
      const kit = { on: () => { if (++n === 2) throw new Error("x"); return off; } };
      expect(() => wallets()(kit, Types)()).not.toThrow();
      expect(off).toHaveBeenCalledTimes(1);

      const f = fakeKit();
      wallets()(f.kit, Types);
      expect(() => f.emit(Types.WALLET_SELECTED, null)).not.toThrow();
    });

    it("on that returns no function: cancelling silences the old handler and resubscribing does not duplicate", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      for (const ret of [undefined, Promise.resolve(() => {})]) {
        const handlers: ((e: unknown) => void)[] = [];
        const kit = { on: (_t: string, h: (e: unknown) => void) => { handlers.push(h); return ret; } };
        const before = posts(fetchMock).length;
        const cancel = wallets()(kit, Types);
        const old = handlers.slice();
        cancel();
        wallets()(kit, Types);
        // The handlers from the first cycle stay alive in the kit, but do not send.
        for (const h of old) h({ eventType: Types.WALLET_SELECTED, payload: { id: "freighter" } });
        await vi.advanceTimersByTimeAsync(50);
        expect(posts(fetchMock)).toHaveLength(before);
        // Only the new handler sends, once.
        handlers.slice(old.length)[0]!({ eventType: Types.WALLET_SELECTED, payload: { id: "freighter" } });
        await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(before + 1));
      }
    });

    it("a payload with a throwing getter, an object id and a throwing off do not propagate", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const handlers: ((e: unknown) => void)[] = [];
      const kit = {
        on: (_t: string, h: (e: unknown) => void) => {
          handlers.push(h);
          return () => { throw new Error("broken off"); };
        },
      };
      const cancel = wallets()(kit, Types);
      const boom = { get payload(): never { throw new Error("getter"); } };
      expect(() => handlers[0]!(boom)).not.toThrow();
      handlers[0]!({ payload: { id: { toString: () => "freighter" } } });
      handlers[0]!({ payload: { id: "a".repeat(40) } });
      await vi.advanceTimersByTimeAsync(50);
      expect(posts(fetchMock)).toHaveLength(1);
      expect(() => cancel()).not.toThrow();
    });

    it("uses no cookie or storage", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      const f = fakeKit();
      wallets()(f.kit, Types);
      f.emit(Types.WALLET_SELECTED, { id: "freighter" });
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
      expect(document.cookie).toBe("");
      expect(localStorage.length).toBe(0);
      expect(sessionStorage.length).toBe(0);
    });
  });

  it("does nothing without a valid data-site", async () => {
    start(script({ src: SRC }));
    start(script({ src: SRC, "data-site": "abc" }));
    start(null);
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("without a challenge, sends no event and tries again on the next one", async () => {
    let fail = true;
    fetchMock = gateway(() => (fail ? new Response(null, { status: 503 }) : Response.json({ t: TOKEN, d: BITS })));
    vi.stubGlobal("fetch", fetchMock);

    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise((r) => queueMicrotask(() => r(null)));
    expect(posts(fetchMock)).toHaveLength(0);

    fail = false;
    history.pushState(null, "", "/docs");
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(sent(fetchMock)[0]!.payload.url).toBe("/docs");
  });

  it("uses one challenge per page and renews after 5 minutes", async () => {
    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));

    history.pushState(null, "", "/a");
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== "POST")).toHaveLength(1);

    vi.advanceTimersByTime(5 * 60_000 + 1);
    history.pushState(null, "", "/b");
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(3));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== "POST")).toHaveLength(2);
  });

  it("counts SPA route changes, once per route", async () => {
    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));

    history.pushState(null, "", "/docs");
    document.title = "Docs";
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    // replaceState on the same route (e.g. only the state changed) does not count.
    history.replaceState({ tab: 2 }, "", "/docs");
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    // Going back in the browser changes the URL without going through pushState and fires popstate.
    History.prototype.replaceState.call(history, null, "", "/home");
    dispatchEvent(new PopStateEvent("popstate"));
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);

    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(3));
    const events = sent(fetchMock).map((e) => e.payload);
    expect(events.map((e) => e.url)).toEqual(["/home", "/docs", "/home"]);
    expect(events[1]).toMatchObject({ title: "Docs", referrer: location.origin });
    expect(events[2]).toMatchObject({ referrer: location.origin });
  });

  it("counts SPA routes by fragment (hashchange)", async () => {
    stop = start(script({ src: SRC, "data-site": SITE }));
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));

    History.prototype.replaceState.call(history, null, "", "/home#/docs");
    dispatchEvent(new HashChangeEvent("hashchange"));
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    // An anchor on the same page is not a route.
    History.prototype.replaceState.call(history, null, "", "/home#section");
    dispatchEvent(new HashChangeEvent("hashchange"));
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);

    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(3));
    const events = sent(fetchMock).map((e) => e.payload);
    expect(events.map((e) => e.url)).toEqual(["/home", "/home#/docs", "/home"]);
    expect(events[2]).toMatchObject({ referrer: location.origin });
  });

  describe("the visitor's choice", () => {
    type Api = { event(n: string): void; optOut(): void; optIn(): void; allowed(): boolean };
    const api = () => (window as unknown as { stellytics: Api }).stellytics;
    // Long enough for a proof already being solved to finish and be sent.
    const settle = async () => {
      for (let i = 0; i < 2000; i++) await new Promise((resolve) => setImmediate(resolve));
    };

    afterEach(async () => {
      await settle();
      localStorage.clear();
      delete (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl;
    });

    it("optOut stops page views and events, and lasts across page loads", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(api().allowed()).toBe(true);
      expect(localStorage.length).toBe(0);

      api().optOut();
      expect(api().allowed()).toBe(false);
      api().event("clicked");
      history.pushState(null, "", "/docs");
      vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
      await settle();
      expect(posts(fetchMock)).toHaveLength(1);

      // Next page load: not even the challenge is requested.
      stop();
      fetchMock.mockClear();
      stop = start(script({ src: SRC, "data-site": SITE }));
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("optOut asks once for the erasure of today's visits, with nothing about the visitor", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      api().optOut();
      await vi.waitFor(() => expect(erasures(fetchMock)).toHaveLength(1));
      const [url, init] = erasures(fetchMock)[0]!;
      expect(url).toBe(new URL("/x", SRC).href);
      expect(init.credentials).toBe("omit");
      expect((init.headers as Record<string, string>)["Content-Type"]).toBe("text/plain");
      const body = JSON.parse(init.body as string) as { website: string; p: { t: string; n: string } };
      expect(Object.keys(body).sort()).toEqual(["p", "website"]);
      expect(body.website).toBe(SITE);
      expect(body.p.t).toBe(TOKEN);

      // Already refused: nothing more to erase, nothing more is sent.
      fetchMock.mockClear();
      api().optOut();
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("optOut sends nothing when the browser was never counted", async () => {
      stop = start(script({ src: SRC, "data-site": SITE, "data-consent": "required" }));
      api().optOut();
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
      expect({ ...localStorage }).toEqual({ [CHOICE_KEY]: "out" });
    });

    it("optOut followed by optIn asks for no erasure", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      api().optOut();
      api().optIn();
      await settle();
      expect(erasures(fetchMock)).toHaveLength(0);
      expect(api().allowed()).toBe(true);
    });

    it("optOut sends nothing with Global Privacy Control on", async () => {
      Object.defineProperty(navigator, "globalPrivacyControl", { value: true, configurable: true });
      stop = start(script({ src: SRC, "data-site": SITE }));
      api().optOut();
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
      expect({ ...localStorage }).toEqual({ [CHOICE_KEY]: "out" });
    });

    it("optOut still refuses when the gateway does not answer", async () => {
      fetchMock.mockImplementation(async () => {
        throw new Error("offline");
      });
      stop = start(script({ src: SRC, "data-site": SITE }));
      expect(() => api().optOut()).not.toThrow();
      await settle();
      expect(api().allowed()).toBe(false);
      expect(erasures(fetchMock)).toHaveLength(0);
    });

    it("stores only the choice", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      api().optOut();
      expect({ ...localStorage }).toEqual({ [CHOICE_KEY]: "out" });
      api().optIn();
      expect({ ...localStorage }).toEqual({ [CHOICE_KEY]: "in" });
      expect(document.cookie).toBe("");
    });

    it("sends nothing already in progress when the visitor refuses", async () => {
      stop = start(script({ src: SRC, "data-site": SITE }));
      api().optOut();
      await settle();
      expect(posts(fetchMock)).toHaveLength(0);
    });

    it("optIn after optOut counts the current page once", async () => {
      localStorage.setItem(CHOICE_KEY, "out");
      stop = start(script({ src: SRC, "data-site": SITE }));
      api().optIn();
      api().optIn();
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      api().optOut();
      api().optIn();
      await settle();
      expect(posts(fetchMock)).toHaveLength(1);
    });

    it("Global Privacy Control sends nothing, even after optIn", async () => {
      Object.defineProperty(navigator, "globalPrivacyControl", { value: true, configurable: true });
      stop = start(script({ src: SRC, "data-site": SITE }));
      api().optIn();
      api().event("clicked");
      await settle();
      expect(api().allowed()).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each(["required", "", "yes"])("data-consent=%j waits for optIn, then keeps it", async (value) => {
      stop = start(script({ src: SRC, "data-site": SITE, "data-consent": value }));
      api().event("clicked");
      history.pushState(null, "", "/docs");
      vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(localStorage.length).toBe(0);

      api().optIn();
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(sent(fetchMock)[0]!.payload.url).toBe("/docs");

      stop();
      stop = start(script({ src: SRC, "data-site": SITE, "data-consent": value }));
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
    });

    it("keeps the choice for the page when storage is blocked", async () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
      try {
        stop = start(script({ src: SRC, "data-site": SITE }));
        await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
        api().optOut();
        api().event("clicked");
        await settle();
        expect(posts(fetchMock)).toHaveLength(1);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  // data-consent="auto" (decision 0022): the gateway says whether the visitor's
  // country asks for consent.
  describe("consent by country", () => {
    type Api = {
      event(n: string): void;
      optOut(): void;
      optIn(): void;
      allowed(): boolean;
      needsConsent(): Promise<boolean>;
    };
    const api = () => (window as unknown as { stellytics: Api }).stellytics;
    const settle = async () => {
      for (let i = 0; i < 2000; i++) await new Promise((resolve) => setImmediate(resolve));
    };
    const challenges = () => fetchMock.mock.calls.filter(([, init]) => init?.method !== "POST").map(([url]) => new URL(url));
    const answering = (o: unknown) => {
      fetchMock = gateway(() => Response.json({ t: TOKEN, d: BITS, o }));
      vi.stubGlobal("fetch", fetchMock);
    };
    const load = (attrs: Record<string, string> = { "data-consent": "auto" }) => {
      stop = start(script({ src: SRC, "data-site": SITE, ...attrs }));
    };

    afterEach(async () => {
      await settle();
      localStorage.clear();
      delete (navigator as { globalPrivacyControl?: boolean }).globalPrivacyControl;
    });

    it("no opt-in needed: counts the page and its first events, with one challenge", async () => {
      answering(0);
      load();
      api().event("early"); // before the gateway answers
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));
      expect(sent(fetchMock).map((e) => e.payload.name ?? "view")).toEqual(["view", "early"]);
      expect(api().allowed()).toBe(true);
      expect(await api().needsConsent()).toBe(false);
      expect(challenges().map((u) => u.search)).toEqual([`?s=${SITE}&o=1`]);
      expect(localStorage.length).toBe(0);
    });

    it("opt-in needed: sends nothing and does not solve the proof until optIn, then counts the page once", async () => {
      answering(1);
      const digest = vi.spyOn(crypto.subtle, "digest");
      load();
      api().event("early");
      expect(await api().needsConsent()).toBe(true);
      await settle();
      expect(posts(fetchMock)).toHaveLength(0);
      expect(digest).not.toHaveBeenCalled();
      expect(localStorage.length).toBe(0);

      api().optIn();
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      await settle();
      expect(posts(fetchMock)).toHaveLength(1);
      expect(await api().needsConsent()).toBe(false);
      expect(challenges()).toHaveLength(1);
      digest.mockRestore();
    });

    it.each([["an older gateway", undefined], ["an odd answer", "0"], ["null", null]])(
      "%s counts as opt-in needed",
      async (_, o) => {
        answering(o);
        load();
        expect(await api().needsConsent()).toBe(true);
        await settle();
        expect(posts(fetchMock)).toHaveLength(0);
      },
    );

    it("no answer counts as opt-in needed, and the next event asks again", async () => {
      let up = false;
      fetchMock = gateway(() => (up ? Response.json({ t: TOKEN, d: BITS, o: 0 }) : new Response(null, { status: 503 })));
      vi.stubGlobal("fetch", fetchMock);
      load();
      expect(await api().needsConsent()).toBe(true);
      await settle();
      expect(posts(fetchMock)).toHaveLength(0);
      up = true;
      api().event("later");
      await vi.waitFor(() => expect(sent(fetchMock).map((e) => e.payload.name)).toEqual(["later"]));
    });

    it("optIn before the answer counts the page once, whatever the country", async () => {
      for (const o of [0, 1]) {
        localStorage.clear();
        answering(o);
        load();
        api().optIn();
        await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
        await settle();
        expect(posts(fetchMock), `o = ${o}`).toHaveLength(1);
        stop();
      }
    });

    it("optOut before the answer asks for the erasure only where the visitor was being counted", async () => {
      for (const [o, want] of [[0, 1], [1, 0]] as const) {
        localStorage.clear();
        answering(o);
        load();
        api().optOut();
        await settle();
        expect(posts(fetchMock), `o = ${o}`).toHaveLength(0);
        expect(erasures(fetchMock), `o = ${o}`).toHaveLength(want);
        stop();
      }
    });

    it("a stored choice or Global Privacy Control decides without the country", async () => {
      answering(1);
      localStorage.setItem(CHOICE_KEY, "in");
      load();
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(await api().needsConsent()).toBe(false);
      stop();

      for (const gpc of [false, true]) {
        answering(0);
        localStorage.clear();
        if (gpc) Object.defineProperty(navigator, "globalPrivacyControl", { value: true, configurable: true });
        else localStorage.setItem(CHOICE_KEY, "out");
        load();
        expect(await api().needsConsent()).toBe(false);
        await settle();
        expect(fetchMock).not.toHaveBeenCalled();
        stop();
      }
    });

    it("other tags never ask about the country, and needsConsent follows the tag", async () => {
      answering(0);
      load({});
      await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
      expect(await api().needsConsent()).toBe(false);
      expect(challenges()[0]!.search).toBe(`?s=${SITE}`);
      stop();

      // Any other value, a mistyped "auto" included, asks everywhere.
      for (const value of ["required", "Auto", "auto "]) {
        answering(0);
        load({ "data-consent": value });
        expect(await api().needsConsent(), value).toBe(true);
        await settle();
        expect(fetchMock).not.toHaveBeenCalled();
        stop();
      }
    });
  });

  it("writes no cookie or storage unless the visitor chooses", async () => {
    const cookie = vi.spyOn(document, "cookie", "set");
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    stop = start(script({ src: SRC, "data-site": SITE }));
    history.pushState(null, "", "/other");
    vi.advanceTimersByTime(NAVIGATION_DELAY_MS);
    await vi.waitFor(() => expect(posts(fetchMock)).toHaveLength(2));

    expect(cookie).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
  });
});

describe("validateCustomEvent", () => {
  it("accepts string, number and boolean", () => {
    expect(validateCustomEvent("a.b-c_d:e", { x: "y", n: 1.5, b: false })).toEqual({ x: "y", n: 1.5, b: false });
    expect(validateCustomEvent("a")).toEqual({});
  });

  it("rejects a name, keys and values outside the contract", () => {
    expect(validateCustomEvent("", {})).toBeNull();
    expect(validateCustomEvent("a b")).toBeNull();
    expect(validateCustomEvent("a".repeat(51))).toBeNull();
    expect(validateCustomEvent(1 as unknown as string)).toBeNull();
    expect(validateCustomEvent("a", { "a b": 1 })).toBeNull();
    expect(validateCustomEvent("a", { a: null })).toBeNull();
    expect(validateCustomEvent("a", { a: [1] })).toBeNull();
    expect(validateCustomEvent("a", { a: NaN })).toBeNull();
    expect(validateCustomEvent("a", { a: "x".repeat(101) })).toBeNull();
    expect(validateCustomEvent("a", Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 1])))).toBeNull();
    expect(validateCustomEvent("a", [1])).toBeNull();
    expect(validateCustomEvent("a", JSON.parse('{"__proto__":1}'))).toBeNull();
    expect(validateCustomEvent("a", { ["k".repeat(41)]: 1 })).toBeNull();
    expect(validateCustomEvent("a", { ["k".repeat(40)]: "x".repeat(100) })).not.toBeNull();
  });
});
