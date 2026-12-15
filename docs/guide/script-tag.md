# Script tag

One tag in the `<head>` of your pages counts page views, with no cookies.

## Add the tag

Put this tag in the `<head>` of every page, with your gateway and website ID:

```html
<script
  defer
  src="https://<gateway>/s/v1.9.0/n.js"
  integrity="sha384-FYa6eO/yeIUumxzekmxfq+Fg8tC8y8AW8Ee7B1lQNwDhCS7CKvuti6s7dZ7L3N2g"
  crossorigin="anonymous"
  data-site="<website-id>"
></script>
```

## Next.js

Put the same tag inside `<head>` in `app/layout.tsx` (in JSX, write `crossOrigin`). Do not load it with `next/script` and `lazyOnload`: the first page view may be lost.

## Requirements

- **HTTPS** (or `localhost`). On plain HTTP the browser does not offer what the script needs, and nothing is sent.
- Keep `integrity` and `crossorigin="anonymous"` together: the browser checks the file before running it.

## Let visitors refuse

Put a button or link on your privacy page:

```html
<button type="button" onclick="window.stellytics?.optOut()">Do not count my visits</button>
```

- From then on nothing is sent from that browser, on any page of the same origin (`https://example.org` and `https://app.example.org` are two).
- That browser's visits of the day (UTC) are erased within about 15 minutes. The visitor gives no name or email: the request is matched by the same network and browser the visits came from, so it does not reach earlier days or visits from another network. It is a best effort: visits made before a restart of the gateway that day are not reached either, and all individual visits are deleted after 7 days anyway.
- Call `optOut()` only when the visitor refuses. Since v1.8.0 it erases; do not use it as a default state on every page load.
- `window.stellytics.optIn()` undoes it, and `window.stellytics.allowed()` says whether visits are being counted.
- The choice is kept in the browser's `localStorage` as `in` or `out`. It is the only thing the script ever stores, and only after the visitor chooses.
- Browsers with **Global Privacy Control** on are never counted; your site has nothing to do.

The page with the button must also load the script, and be on the domain you registered for the website or a subdomain of it: an erasure request from any other site is ignored. France, the United Kingdom and Switzerland ask for this option; see [where opt-in is needed](../privacy.md#8-jurisdictions-where-opt-in-is-needed).

## Ask for consent only where it is needed

Some countries, such as Germany, ask for consent before any measurement. With `data-consent="auto"`, stellytics finds the visitor's country and waits for consent only where [our position](../privacy.md#8-jurisdictions-where-opt-in-is-needed) is that it is needed:

```html
<script
  defer
  src="https://<gateway>/s/v1.9.0/n.js"
  integrity="sha384-FYa6eO/yeIUumxzekmxfq+Fg8tC8y8AW8Ee7B1lQNwDhCS7CKvuti6s7dZ7L3N2g"
  crossorigin="anonymous"
  data-site="<website-id>"
  data-consent="auto"
></script>
```

Then show your banner only to who has to be asked:

```html
<script>
  addEventListener("load", async () => {
    if (await window.stellytics?.needsConsent()) showYourBanner();
  });
  // In the banner: accept calls window.stellytics?.optIn(), refuse calls window.stellytics?.optOut()
</script>
```

- **Not asked:** visitors in France, Spain, Italy, the Netherlands, the United Kingdom, Switzerland, Brazil and California. You still need the button to refuse and the notice in your privacy policy.
- **Asked:** everyone else, including when the country is unknown or the gateway does not answer.
- `needsConsent()` is also false after the visitor has chosen and when the browser has Global Privacy Control on.
- The country is found from the truncated IP and never stored or sent to your page. It can be wrong, for example behind a VPN.

To ask in every country, use `data-consent="required"` instead.

Where consent is needed, the script records nothing until your consent banner calls `window.stellytics?.optIn()`. The current page is counted at that moment, and the choice lasts for the next visits. If the visitor withdraws consent, call `optOut()`, which also erases their visits of the day.

## Versions never change

- Each version (`/s/vX.Y.Z/n.js`) is immutable, and the script never updates itself.
- To upgrade, change the version in the path **and** the `integrity` hash.
- Use **v1.9.0**. Custom events need v1.4.0 or newer, wallet counts v1.5.0, the visitor's choice v1.7.0, erasing the day's visits on refusal v1.8.0, and `data-consent="auto"` v1.9.0. On an older version, `auto` asks in every country.

## What a page view carries

- Website ID, hostname and path. The query string is never sent, `utm_*` included.
- The site the visitor came from, such as `https://github.com`, never the page.

The script also sends the page title and the screen size, and neither is kept: the gateway drops the title, and the screen size is blanked within minutes (every 15 by default).

**Do not put personal data in paths**, such as `/profile/maria@example.com`: they would be stored.

## Ad blockers

The script and its endpoints use neutral names. Also give the gateway a neutral host name, such as `e.<your-domain>`, without words like `analytics`, `track` or `stats`. Some visitors will still be blocked.
