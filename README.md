# QuickCast

A Chrome extension that sends video and audio from the page you're on to a **Roku**,
a **Chromecast**, or an **Apple TV** on your local network.

## Install

```
chrome://extensions  →  enable Developer mode  →  Load unpacked  →  select this folder
```

Icons are checked in. To regenerate them: `node tools/make-icons.mjs`.

## Using it

1. Play the video you want on any page.
2. Click the QuickCast toolbar icon.
3. Press **Scan** once — found devices are remembered.
4. Pick a **Source**, then click a **Device**.

Sources come from two places: `<video>`/`<audio>` elements in the page (including
iframes), and media URLs seen going over the network — the latter is how HLS
(`.m3u8`) and DASH (`.mpd`) streams get picked up. You can also paste a URL directly.

## The one constraint that matters

**The TV fetches the media itself.** Your browser is only the remote control. So a
URL only works if the receiver can reach it unauthenticated:

- ✅ Direct `.mp4` / `.m3u8` / `.mp3` links, public CDNs, self-hosted files.
- ❌ Netflix, Disney+, Prime, and friends. Those are DRM-protected, and the video
  element's `src` is a `blob:` URL backed by Media Source Extensions — there is no
  URL to hand over. QuickCast greys these out rather than failing silently.
- ❌ Anything gated behind a login cookie or a signed, IP-bound URL.

## Per-target notes

### Roku — fully supported

Uses [ECP](https://developer.roku.com/docs/developer-program/dev-tools/external-control-api.md)
over plain HTTP on port 8060. Discovery is a subnet sweep of `/query/device-info`
(SSDP would need UDP multicast, which extensions can't do). Playback launches
Roku Media Player (channel `2213`), falling back to Play On Roku (`15985`). The
transport controls map to `/keypress/*`, and now-playing state comes from
`/query/media-player`.

### Chromecast — supported, with a click

Two platform rules shape this. MV3 bans remotely-hosted code, so the extension
can't load Google's Cast sender SDK in its own pages; and `requestSession()` only
opens the picker on a real user gesture, which `executeScript` does not provide.
So `cast-inject.js` runs in the **page's** world and draws a small "Cast" button in
the corner — your click on that opens Chrome's normal device picker.

If a page's CSP blocks `gstatic.com`, the button says so. Try again on a more
permissive tab, or use Chrome's built-in ⋮ → Cast.

### Apple TV — best effort, and here's why

Chrome has no AirPlay support at all, and AirPlay discovery needs mDNS while the
protocol needs raw sockets — neither is available to an extension. What *is*
reachable is the legacy HTTP endpoint on port 7000, so that's what this uses:
`POST /play` with a `Content-Location`.

That works when:

- the receiver is an older Apple TV, **or**
- Settings → AirPlay → **Allow Access: Everyone**, with no password required.

Recent tvOS builds require HomeKit-style pairing (SRP + a device-specific
handshake) before they accept `/play`, and will answer `403`. There is no way
around that from inside a browser extension — it needs a native helper process
doing the pairing crypto. If you want that, it's a separate piece of work; say the
word and I'll build the helper plus the localhost bridge.

Discovery is the same subnet sweep, probing `/server-info`.

## Settings

- **Subnets** — defaults to `192.168.1, 192.168.0, 10.0.0, 10.0.1`. Enter the first
  three octets, comma separated. Fewer subnets means a much faster scan; check your
  router if you're unsure which one you're on.
- **Add a device by IP** — skips the scan entirely. Useful if your network is a
  `/16`, or if the sweep misses a device.

A full 4-subnet scan is ~1000 addresses × 2 ports at 160-way concurrency, so it
settles in roughly 10 seconds.

## Layout

| File | Role |
| --- | --- |
| `background.js` | Device registry, subnet scanning, media sniffing, all cast/control HTTP |
| `popup.{html,css,js}` | UI; a thin view over the worker's state snapshot |
| `cast-inject.js` | MAIN-world script — the only place Chromecast can work |
| `tools/make-icons.mjs` | Generates the PNG icons |

## Known limits

- No SSDP/mDNS, hence the subnet sweep. This is a hard platform limit, not a shortcut.
- Local files can't be cast — there'd need to be an HTTP server for the TV to pull from,
  and an extension can't listen on a socket.
- AirPlay reports no playback status, so the now-playing line stays blank for it.
- The AirPlay `User-Agent` is set via a declarativeNetRequest rule; if Chrome declines
  to rewrite the extension's own request, receivers that sniff the UA may refuse.
