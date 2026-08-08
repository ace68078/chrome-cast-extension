/* QuickCast — popup UI. */

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

const ui = {
  tab: null,
  state: { devices: [], scan: { running: false, done: 0, total: 0 }, session: null, settings: {} },
  media: [],
  selected: null,
  pageTitle: '',
  statusTimer: null,
  statusKey: null,
};

const CHROMECAST = {
  id: 'chromecast',
  kind: 'chromecast',
  name: 'Chromecast',
  model: 'Chrome picker',
};

/* ---------- helpers ---------- */

function toast(text, kind = '') {
  const el = $('toast');
  el.textContent = text;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), kind === 'err' ? 7000 : 3500);
}

function labelFor(url) {
  try {
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    return name.length > 52 ? name.slice(0, 49) + '…' : name;
  } catch {
    return url.slice(0, 52);
  }
}

const extOf = (url) => (/\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1] || 'media').toLowerCase();

function fmtTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.floor(ms / 1000);
  const parts = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  return (parts[0] ? [parts[0], String(parts[1]).padStart(2, '0')] : [parts[1]])
    .concat(String(parts[2]).padStart(2, '0'))
    .join(':');
}

/* ---------- data ---------- */

async function collectDomMedia(tabId) {
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const out = [];
        for (const el of document.querySelectorAll('video, audio')) {
          let src = el.currentSrc || el.getAttribute('src') || '';
          if (!src) src = el.querySelector('source[src]')?.src || '';
          if (!src) continue;
          out.push({
            url: src,
            kind: el.tagName.toLowerCase(),
            duration: Number.isFinite(el.duration) ? el.duration : 0,
            castable: /^https?:/i.test(src),
          });
        }
        return { media: out, title: document.title };
      },
    });
    const media = [];
    let title = '';
    for (const f of frames) {
      if (!f.result) continue;
      media.push(...f.result.media.map((m) => ({ ...m, source: 'page' })));
      title ||= f.result.title;
    }
    return { media, title };
  } catch {
    return { media: [], title: '' }; // restricted page (chrome://, Web Store, PDF viewer…)
  }
}

function mergeMedia(page, sniffed) {
  const seen = new Set();
  const out = [];
  for (const m of [...page, ...sniffed]) {
    const key = m.url;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...m, label: m.label || labelFor(m.url) });
  }
  // Castable first, page elements ahead of network sniffs.
  return out.sort(
    (a, b) => b.castable - a.castable || (a.source === 'page' ? -1 : 0) - (b.source === 'page' ? -1 : 0)
  );
}

async function refreshMedia() {
  const res = await send({ type: 'getState', tabId: ui.tab.id });
  if (res?.ok) ui.state = res.state;
  const dom = await collectDomMedia(ui.tab.id);
  ui.pageTitle = dom.title || ui.tab.title || '';
  ui.media = mergeMedia(dom.media, res?.media || []);
  if (!ui.media.some((m) => m.url === ui.selected)) {
    ui.selected = ui.media.find((m) => m.castable)?.url ?? null;
  }
  render();
}

/* ---------- rendering ---------- */

function renderSources() {
  const box = $('sources');
  box.replaceChildren();

  if (!ui.media.length) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = 'No media found yet. Start the video, then reopen QuickCast.';
    box.append(d);
    return;
  }

  for (const m of ui.media) {
    const el = document.createElement('button');
    el.className = 'item' + (m.url === ui.selected ? ' selected' : '');
    el.type = 'button';
    if (!m.castable) el.setAttribute('aria-disabled', 'true');

    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.textContent = m.kind === 'audio' ? '♪' : '▶';

    const body = document.createElement('div');
    body.className = 'body';
    const t = document.createElement('div');
    t.className = 'title';
    t.textContent = m.label;
    const s = document.createElement('div');
    s.className = 'sub';
    s.textContent = m.castable
      ? [m.source === 'page' ? 'on page' : 'network', m.duration ? fmtTime(m.duration * 1000) : null]
          .filter(Boolean)
          .join(' · ')
      : 'blob/DRM stream — the TV cannot fetch this';
    body.append(t, s);

    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = extOf(m.url);

    el.append(glyph, body, badge);
    if (m.castable) {
      el.addEventListener('click', () => {
        ui.selected = m.url;
        render();
      });
    }
    box.append(el);
  }
}

function deviceGlyph(kind) {
  return kind === 'roku' ? '📺' : kind === 'airplay' ? '' : '⌁';
}

function renderDevices() {
  const box = $('devices');
  box.replaceChildren();

  const list = [CHROMECAST, ...ui.state.devices];
  for (const dev of list) {
    const el = document.createElement('div');
    el.className = 'item';

    const glyph = document.createElement('span');
    glyph.className = 'glyph';
    glyph.textContent = deviceGlyph(dev.kind);

    const body = document.createElement('div');
    body.className = 'body';
    const t = document.createElement('div');
    t.className = 'title';
    t.textContent = dev.alias || dev.name;
    const s = document.createElement('div');
    s.className = 'sub';
    s.textContent =
      dev.kind === 'chromecast'
        ? 'Choose a device in the page dialog'
        : `${dev.model} · ${dev.ip}${dev.kind === 'airplay' ? ' · legacy AirPlay' : ''}`;
    body.append(t, s);

    el.append(glyph, body);

    if (dev.kind !== 'chromecast') {
      const kill = document.createElement('button');
      kill.className = 'kill';
      kill.textContent = '✕';
      kill.title = 'Forget this device';
      kill.addEventListener('click', async (e) => {
        e.stopPropagation();
        await send({ type: 'removeDevice', id: dev.id });
        await refreshMedia();
      });
      el.append(kill);
    }

    el.addEventListener('click', () => castTo(dev));
    box.append(el);
  }

  if (ui.state.devices.length === 0) {
    const d = document.createElement('div');
    d.className = 'empty';
    d.textContent = 'No Roku or Apple TV found. Hit Scan, or add one by IP in settings.';
    box.append(d);
  }
}

function renderNowPlaying() {
  const panel = $('now');
  const s = ui.state.session;

  if (!s) {
    clearInterval(ui.statusTimer);
    ui.statusKey = null;
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  // Scan progress re-renders often; don't restart the poller for the same session.
  const key = `${s.deviceId}|${s.at}`;
  if (key === ui.statusKey) return;
  ui.statusKey = key;
  clearInterval(ui.statusTimer);

  $('now-device').textContent = s.deviceName;
  $('now-title').textContent = s.title;
  $('now-title').title = s.url;

  const statusEl = $('now-status');
  statusEl.textContent = s.kind === 'roku' ? 'Checking…' : 'AirPlay gives no status feed.';

  if (s.kind === 'roku') {
    const poll = async () => {
      const res = await send({ type: 'status', deviceId: s.deviceId });
      const st = res?.status;
      statusEl.textContent = !st
        ? 'No playback reported.'
        : `${st.state ?? 'unknown'} · ${fmtTime(st.position)} / ${fmtTime(st.duration)}`;
    };
    poll();
    ui.statusTimer = setInterval(poll, 2000);
  }
}

function renderScan() {
  const { running, done, total } = ui.state.scan;
  $('scanbar').hidden = !running;
  $('scanfill').style.width = total ? `${Math.round((done / total) * 100)}%` : '0%';
  $('scan').disabled = running;
  $('scan').textContent = running ? `${done}/${total}` : 'Scan';
}

function render() {
  renderScan();
  renderNowPlaying();
  renderSources();
  renderDevices();
  if (document.activeElement !== $('subnets')) {
    $('subnets').value = (ui.state.settings.subnets || []).join(', ');
  }
  $('hint').textContent = 'The TV downloads the media itself — pages behind a login usually fail.';
}

/* ---------- actions ---------- */

function currentUrl() {
  const custom = $('custom-url').value.trim();
  return custom || ui.selected;
}

async function castTo(dev) {
  const url = currentUrl();
  if (!url) return toast('Pick a source first.', 'err');

  if (dev.kind === 'chromecast') return castChromecast(url);

  toast(`Sending to ${dev.alias || dev.name}…`);
  const res = await send({
    type: 'cast',
    deviceId: dev.id,
    url,
    title: ui.pageTitle || labelFor(url),
  });
  if (!res?.ok) return toast(res?.error || 'Cast failed', 'err');
  ui.state.session = res.session;
  render();
  toast('Playing.', 'ok');
}

/* Chromecast needs Google's sender SDK, which MV3 will not let an extension page
 * load, and its picker needs a real user gesture. Both problems go away if we
 * run in the page's own world and let the user click a button we put there. */
async function castChromecast(url) {
  if (!/^https?:/i.test(ui.tab.url || '')) {
    return toast('Chromecast needs a normal web page open in this tab.', 'err');
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId: ui.tab.id },
      world: 'MAIN',
      files: ['cast-inject.js'],
    });
    await chrome.scripting.executeScript({
      target: { tabId: ui.tab.id },
      world: 'MAIN',
      func: (u, t) => window.__quickcast?.start(u, t),
      args: [url, ui.pageTitle || labelFor(url)],
    });
    toast('Click the Cast button on the page to choose a device.', 'ok');
    setTimeout(() => window.close(), 900);
  } catch (e) {
    toast(`Could not inject the Cast SDK here: ${e.message}`, 'err');
  }
}

/* ---------- wiring ---------- */

$('scan').addEventListener('click', () => {
  const subnets = $('subnets').value.split(',').map((s) => s.trim()).filter(Boolean);
  send({ type: 'scan', subnets: subnets.length ? subnets : undefined });
  toast('Scanning the network…');
});

$('settings-toggle').addEventListener('click', () => {
  $('settings').hidden = !$('settings').hidden;
});

$('subnets').addEventListener('change', () => {
  const subnets = $('subnets').value.split(',').map((s) => s.trim()).filter(Boolean);
  send({ type: 'setSubnets', subnets });
});

$('add-device').addEventListener('click', async () => {
  const ip = $('manual-ip').value.trim();
  if (!ip) return;
  $('add-device').disabled = true;
  const res = await send({ type: 'addDevice', ip });
  $('add-device').disabled = false;
  if (!res?.ok) return toast(res?.error || 'Could not reach that address', 'err');
  $('manual-ip').value = '';
  toast(`Added ${res.device.name}`, 'ok');
  await refreshMedia();
});

$('use-custom').addEventListener('click', () => {
  const v = $('custom-url').value.trim();
  if (!v) return;
  ui.selected = v;
  render();
  toast('Custom URL selected — now pick a device.');
});

$('now-close').addEventListener('click', async () => {
  await send({ type: 'clearSession' });
  ui.state.session = null;
  render();
});

for (const btn of document.querySelectorAll('.controls button')) {
  btn.addEventListener('click', async () => {
    const s = ui.state.session;
    if (!s) return;
    const res = await send({ type: 'control', deviceId: s.deviceId, action: btn.dataset.action });
    if (!res?.ok) toast(res?.error || 'Control failed', 'err');
    else if (btn.dataset.action === 'home') {
      ui.state.session = null;
      render();
    }
  });
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'state') {
    const wasScanning = ui.state.scan.running;
    ui.state = msg.payload;
    render();
    if (wasScanning && !ui.state.scan.running) {
      toast(`Scan finished — ${ui.state.devices.length} device(s).`, 'ok');
    }
  }
});

(async function boot() {
  [ui.tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await refreshMedia();
})();
