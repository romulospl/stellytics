# Data collected

What stellytics stores, and what it never does.

## From your website visitors

- Website ID, hostname and path (plus only `utm_*` parameters).
- Referrer without query or fragment.
- Country, browser, operating system and device class, derived from the truncated IP and the User-Agent.
- For [custom events](custom-events.md): the name and the properties you send. The [Wallets Kit](wallets-kit.md) adapter sends only the wallet's name, never an address.

The script also sends the page title, the language and the screen size, and none of them is kept: the gateway drops the title, and the language and screen size are blanked within minutes (every 15 by default). So are the region and city that the analytics engine derives from the truncated IP.

Visitor events are pseudonymised at collection: the session ID depends on a random key that exists only in the gateway's memory and is replaced at the end of each UTC day. After that day nobody, including the operator, can link stored events to a person. Raw events are deleted after 7 days; only counts remain. This is why unique visitors are counted per UTC day.

## Never collected from visitors

- **No cookies**, no `localStorage` or `sessionStorage`, no identifier kept in the browser.
- **No full IP.** The gateway truncates it before anything else (`203.0.113.77` becomes `203.0.113.0`; IPv6 keeps only the first /48).
- No session recording and no heatmaps.

## From your API

- Per minute: normalized route, method, status, request count and latency distribution.
- No IPs, request bodies, users or traces. Traces, spans and logs are dropped by the collector.

## What you control

- Paths, routes and custom event properties are defined by your project. Keep personal data out of them.
- The script uses no cookies, but some countries still ask for consent or an opt-out. [Where opt-in is needed](../privacy.md#8-jurisdictions-where-opt-in-is-needed) lists them and what your site has to do in each.

The full analysis is in [the privacy document](../privacy.md), which is not legal advice.
