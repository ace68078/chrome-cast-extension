/* QuickCast — runs in the page's MAIN world.
 *
 * Two constraints drive this file. MV3 forbids an extension page from loading
 * Google's remotely-hosted Cast sender SDK, and chrome.cast's device picker only
 * opens on a genuine user gesture. Living in the page solves the first; the
 * button we draw here supplies the second.
 */

if (!window.__quickcast) {
  const SDK = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';

  const CONTENT_TYPES = {
    m3u8: 'application/x-mpegURL', mpd: 'application/dash+xml', mp4: 'video/mp4',
    m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska',
    ts: 'video/mp2t', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac',
    flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg',
  };

  const contentType = (url) =>
    CONTENT_TYPES[(/\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1] || '').toLowerCase()] || 'video/mp4';

  function loadSdk() {
    if (window.cast?.framework) return Promise.resolve();
    if (loadSdk.pending) return loadSdk.pending;

    loadSdk.pending = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Cast SDK did not load — this page probably blocks gstatic.com')),
        10000
      );
      const prev = window.__onGCastApiAvailable;
      window.__onGCastApiAvailable = (available, reason) => {
        if (typeof prev === 'function') prev(available, reason);
        clearTimeout(timer);
        available ? resolve() : reject(new Error(reason || 'Cast is unavailable in this browser'));
      };
      const s = document.createElement('script');
      s.src = SDK;
      s.onerror = () => {
        clearTimeout(timer);
        reject(new Error("The page's CSP blocked the Cast SDK"));
      };
      (document.head || document.documentElement).append(s);
    });
    return loadSdk.pending;
  }

  // Not named `cast` — that identifier belongs to the SDK's global namespace.
  async function startCast(url, title) {
    await loadSdk();
    const ctx = window.cast.framework.CastContext.getInstance();
    ctx.setOptions({
      receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
      autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
    });

    await ctx.requestSession(); // opens Chrome's device picker
    const session = ctx.getCurrentSession();
    if (!session) throw new Error('No Cast session was established');

    const info = new chrome.cast.media.MediaInfo(url, contentType(url));
    info.metadata = new chrome.cast.media.GenericMediaMetadata();
    info.metadata.title = title || url;
    await session.loadMedia(new chrome.cast.media.LoadRequest(info));
  }

  /* Floating prompt, isolated in a shadow root so page CSS cannot touch it. */
  function prompt(url, title) {
    document.getElementById('quickcast-root')?.remove();

    const host = document.createElement('div');
    host.id = 'quickcast-root';
    host.style.cssText = 'position:fixed;inset:auto 16px 16px auto;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        .card{display:flex;align-items:center;gap:10px;padding:10px 12px;border-radius:12px;
          background:#1e2127;color:#e8eaed;box-shadow:0 8px 28px rgba(0,0,0,.42);
          font:13px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;max-width:340px}
        .txt{min-width:0}
        .t{font-weight:600}
        .s{color:#9aa1ac;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:200px}
        button{border:0;border-radius:8px;padding:7px 12px;font:inherit;font-weight:600;cursor:pointer}
        .go{background:#5c7cfa;color:#0b0d10}
        .x{background:transparent;color:#9aa1ac;padding:7px 8px}
        .err{color:#ff6b6b}
      </style>
      <div class="card">
        <div class="txt">
          <div class="t">QuickCast</div>
          <div class="s" id="s"></div>
        </div>
        <button class="go" id="go">Cast</button>
        <button class="x" id="x">✕</button>
      </div>`;

    const sub = root.getElementById('s');
    const go = root.getElementById('go');
    sub.textContent = title || url;

    root.getElementById('x').addEventListener('click', () => host.remove());
    go.addEventListener('click', async () => {
      go.disabled = true;
      go.textContent = '…';
      try {
        await startCast(url, title);
        sub.textContent = 'Playing on Chromecast';
        setTimeout(() => host.remove(), 1600);
      } catch (e) {
        sub.className = 's err';
        sub.textContent = e?.message || String(e);
        go.disabled = false;
        go.textContent = 'Retry';
      }
    });

    document.documentElement.append(host);
  }

  window.__quickcast = { start: prompt, cast: startCast };
}
