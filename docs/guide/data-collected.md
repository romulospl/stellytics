# Data collected

What stellytics stores, and what it never does.

## From your website visitors

- Website ID, hostname and path. The query string is never sent, `utm_*` included.
- The site the visitor came from, never the page.
- Country, browser, operating system and device class, derived from the truncated IP and the User-Agent.
- For [custom events](custom-events.md): the name and the properties you send. The [Wallets Kit](wallets-kit.md) adapter sends only the wallet's name, never an address.

The script also sends the page title and the screen size, and neither is kept: the gateway drops the title, and the screen size is blanked within minutes (every 15 by default). So are the region and city that the analytics engine derives from the truncated IP.

Visitor events are pseudonymised at collection: the session ID depends on a random key that exists only in the gateway's memory and is replaced at the end of each UTC day. After that day nobody, including the operator, can link stored events to a person. Raw events are deleted after 7 days; only counts remain. This is why unique visitors are counted per UTC day.

## Never collected from visitors

- **No cookies** and no identifier kept in the browser. The only thing the script can store there is the visitor's own choice to be counted or not, after they make it.
- **Nothing at all** from visitors who [refuse](script-tag.md#let-visitors-refuse) or whose browser has Global Privacy Control on. Refusing also erases what that browser sent earlier the same day, when it can still be found ([details](script-tag.md#let-visitors-refuse)).
- **No full IP.** The gateway truncates it before anything else (`203.0.113.77` becomes `203.0.113.0`; IPv6 keeps only the first /48).
- No session recording and no heatmaps.

## From your API

- Per minute: normalized route, method, status, request count and latency distribution.
- No IPs, request bodies, users or traces. Traces, spans and logs are dropped by the collector.

## What you control

This page describes script v1.9.0. Versions before v1.7.0 also send `utm_*` parameters, the referrer's path and the browser language, and have no opt-out; v1.7.0 has the opt-out but does not erase the day's visits. Global Privacy Control is honoured for every version.

- Paths, routes and custom event properties are defined by your project. Keep personal data out of them.
- The script uses no cookies, but some countries still ask for consent or an opt-out. [Where opt-in is needed](../privacy.md#8-jurisdictions-where-opt-in-is-needed) lists them and what your site has to do in each.

The full analysis is in [the privacy document](../privacy.md), which is not legal advice.
