/* QuickCast — service worker.
 *
 * Owns three things: the device list (Roku via ECP, Apple TV via legacy AirPlay),
 * the media URLs sniffed off each tab, and the current cast session.
 * The popup is a thin view over `snapshot()`.
 */

const ROKU_PORT = 8060;
const AIRPLAY_PORT = 7000;
const PROBE_TIMEOUT = 1200;
const CONCURRENCY = 160;
const DEFAULT_SUBNETS = ['192.168.1', '192.168.0', '10.0.0', '10.0.1'];
const MAX_MEDIA_PER_TAB = 30;

const MEDIA_RE =
  /\.(m3u8|mpd|mp4|m4v|mov|mkv|webm|ts|mp3|m4a|aac|flac|wav|ogg|oga|opus)(?:[?#]|$)/i;

const state = {
  devices: new Map(),
  tabMedia: new Map(),
  scan: { running: false, done: 0, total: 0 },
  session: null,
  settings: { subnets: DEFAULT_SUBNETS },
};

const ready = init();

async function init() {
  const { devices = [], settings = {} } = await chrome.storage.local.get(['devices', 'settings']);
  for (const d of devices) state.devices.set(d.id, d);
  state.settings = { subnets: DEFAULT_SUBNETS, ...settings };
  installAirplayHeaderRule();
}

/* Some AirPlay receivers only answer a client that looks like AirPlay. fetch()
 * refuses to set User-Agent, so push it through declarativeNetRequest instead.
 * Best effort — if the platform declines to rewrite our own request we just send
 * Chrome's default UA and most receivers still accept it. */
function installAirplayHeaderRule() {
  chrome.declarativeNetRequest
    .updateDynamicRules({
      removeRuleIds: [1],
      addRules: [
        {
          id: 1,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'User-Agent', operation: 'set', value: 'AirPlay/320.20' }],
          },
          condition: { urlFilter: `:${AIRPLAY_PORT}/`, resourceTypes: ['xmlhttprequest'] },
        },
      ],
    })
    .catch(() => {});
}

/* ---------- media sniffing ---------- */

chrome.webRequest.onBeforeRequest.addListener(
  (d) => {
    if (d.tabId < 0 || !/^https?:/.test(d.url)) return;
    if (d.type !== 'media' && !MEDIA_RE.test(d.url)) return;
    recordMedia(d.tabId, d.url);
  },
  { urls: ['http://*/*', 'https://*/*'], types: ['media', 'xmlhttprequest', 'other', 'object'] }
);

function recordMedia(tabId, url) {
  let list = state.tabMedia.get(tabId);
  if (!list) state.tabMedia.set(tabId, (list = []));
  if (list.some((m) => m.url === url)) return;
  list.unshift({ url, source: 'network', castable: true, label: labelFor(url) });
  if (list.length > MAX_MEDIA_PER_TAB) list.length = MAX_MEDIA_PER_TAB;
}

chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.url) state.tabMedia.delete(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => state.tabMedia.delete(tabId));

function labelFor(url) {
  try {
    const u = new URL(url);
    const name = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || u.hostname);
    return name.length > 60 ? name.slice(0, 57) + '…' : name;
  } catch {
    return url.slice(0, 60);
  }
}

/* ---------- discovery ---------- */

async function httpText(url, timeout = PROBE_TIMEOUT, init = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout), cache: 'no-store', ...init });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// No DOMParser in a service worker, so pull fields out with regex.
const tag = (xml, name) => new RegExp(`<${name}>([^<]*)</${name}>`, 'i').exec(xml)?.[1]?.trim();
const plistStr = (xml, key) =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`, 'i').exec(xml)?.[1]?.trim();

async function probeRoku(ip) {
  const xml = await httpText(`http://${ip}:${ROKU_PORT}/query/device-info`);
  if (!/<device-info/i.test(xml)) throw new Error('not a Roku');
  return {
    id: `roku:${ip}`,
    kind: 'roku',
    ip,
    name:
      tag(xml, 'user-device-name') ||
      tag(xml, 'friendly-device-name') ||
      tag(xml, 'default-device-name') ||
      `Roku ${ip}`,
    model: tag(xml, 'model-name') || 'Roku',
    lastSeen: Date.now(),
  };
}

const APPLE_MODELS = [
  [/^AppleTV/i, 'Apple TV'],
  [/^AudioAccessory/i, 'HomePod'],
  [/^Macmini|^MacBook|^iMac/i, 'Mac'],
];

async function probeAirplay(ip) {
  const xml = await httpText(`http://${ip}:${AIRPLAY_PORT}/server-info`);
  const model = plistStr(xml, 'model');
  if (!model) throw new Error('no AirPlay server-info');
  const pretty = APPLE_MODELS.find(([re]) => re.test(model))?.[1] || model;
  return {
    id: `airplay:${ip}`,
    kind: 'airplay',
    ip,
    name: `${pretty} (${ip})`,
    model,
    lastSeen: Date.now(),
  };
}

function upsert(device) {
  const prev = state.devices.get(device.id);
  // Keep a name the user typed in by hand over whatever the probe reports.
  state.devices.set(device.id, prev?.alias ? { ...device, alias: prev.alias } : device);
}

async function runScan(subnets) {
  if (state.scan.running) return;
  const targets = [];
  for (const s of subnets) {
    if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(s.trim())) continue;
    for (let i = 1; i < 255; i++) targets.push(`${s.trim()}.${i}`);
  }
  if (!targets.length) throw new Error('No valid subnets to scan');

  state.scan = { running: true, done: 0, total: targets.length };
  broadcast();

  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const ip = targets[next++];
      await Promise.allSettled([
        probeRoku(ip).then(upsert, () => {}),
        probeAirplay(ip).then(upsert, () => {}),
      ]);
      state.scan.done++;
      if (state.scan.done % 16 === 0) broadcast();
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));

  state.scan.running = false;
  await saveDevices();
  broadcast();
}

async function addManual(ip) {
  ip = String(ip || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error('Enter an IPv4 address like 192.168.1.42');
  const results = await Promise.allSettled([probeRoku(ip), probeAirplay(ip)]);
  const found = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!found.length) {
    throw new Error(`Nothing answered on ${ip} (checked ports ${ROKU_PORT} and ${AIRPLAY_PORT})`);
  }
  found.forEach(upsert);
  await saveDevices();
  broadcast();
  return found[0];
}

const saveDevices = () => chrome.storage.local.set({ devices: [...state.devices.values()] });

/* ---------- casting ---------- */

const FORMATS = {
  m3u8: ['v', 'hls'], mpd: ['v', 'dash'], mp4: ['v', 'mp4'], m4v: ['v', 'mp4'],
  mov: ['v', 'mp4'], mkv: ['v', 'mkv'], webm: ['v', 'mkv'], ts: ['v', 'mp4'],
  mp3: ['a', 'mp3'], m4a: ['a', 'm4a'], aac: ['a', 'aac'], flac: ['a', 'flac'],
  wav: ['a', 'wav'], ogg: ['a', 'flac'], oga: ['a', 'flac'], opus: ['a', 'flac'],
};

function mediaKind(url) {
  const ext = /\.([a-z0-9]+)(?:[?#]|$)/i.exec(url)?.[1]?.toLowerCase();
  return FORMATS[ext] || ['v', 'mp4'];
}

/* Roku Media Player (2213) is preinstalled on modern boxes; Play On Roku (15985)
 * is the older equivalent. Ask the device which one it actually has. */
async function rokuPlayerApp(ip) {
  try {
    const xml = await httpText(`http://${ip}:${ROKU_PORT}/query/apps`, 2500);
    if (/id="2213"/.test(xml)) return '2213';
    if (/id="15985"/.test(xml)) return '15985';
  } catch {}
  return '2213';
}

async function castRoku(dev, url, title) {
  const app = await rokuPlayerApp(dev.ip);
  const [t, format] = mediaKind(url);
  const q = new URLSearchParams({
    t, u: url, k: '(null)',
    videoName: title, videoFormat: format,
    songName: title, audioFormat: format,
  });
  const res = await fetch(`http://${dev.ip}:${ROKU_PORT}/launch/${app}?${q}`, {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Roku refused the launch (HTTP ${res.status})`);
}

async function castAirplay(dev, url) {
  const res = await fetch(`http://${dev.ip}:${AIRPLAY_PORT}/play`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/parameters',
      'X-Apple-Session-ID': crypto.randomUUID(),
    },
    body: `Content-Location: ${url}\nStart-Position: 0\n`,
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 403 || res.status === 401) {
    throw new Error('Apple TV requires pairing — see the AirPlay note in the README');
  }
  if (!res.ok) throw new Error(`Apple TV refused playback (HTTP ${res.status})`);
}

async function castTo(deviceId, url, title) {
  const dev = state.devices.get(deviceId);
  if (!dev) throw new Error('Device is no longer in the list — rescan');
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Only http/https URLs can be cast (the TV fetches the file itself)');
  }
  const name = title || labelFor(url);
  if (dev.kind === 'roku') await castRoku(dev, url, name);
  else await castAirplay(dev, url);

  state.session = { deviceId, deviceName: dev.alias || dev.name, kind: dev.kind, url, title: name, at: Date.now() };
  broadcast();
  return { session: state.session };
}

const ROKU_KEYS = {
  play: 'Play', pause: 'Play', back: 'Back', home: 'Home',
  forward: 'Fwd', rewind: 'Rev', select: 'Select',
  volumeUp: 'VolumeUp', volumeDown: 'VolumeDown', mute: 'VolumeMute',
};

async function control(deviceId, action) {
  const dev = state.devices.get(deviceId);
  if (!dev) throw new Error('Unknown device');

  if (dev.kind === 'roku') {
    const key = ROKU_KEYS[action];
    if (!key) throw new Error(`Unsupported action ${action}`);
    const res = await fetch(`http://${dev.ip}:${ROKU_PORT}/keypress/${key}`, {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`Roku rejected ${key} (HTTP ${res.status})`);
    if (action === 'home') state.session = null;
    broadcast();
    return {};
  }

  const path =
    action === 'play' ? '/rate?value=1'
    : action === 'pause' ? '/rate?value=0'
    : action === 'home' ? '/stop'
    : null;
  if (!path) throw new Error(`Unsupported action ${action} for AirPlay`);
  const res = await fetch(`http://${dev.ip}:${AIRPLAY_PORT}${path}`, {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Apple TV rejected ${action} (HTTP ${res.status})`);
  if (action === 'home') state.session = null;
  broadcast();
  return {};
}

async function playbackStatus(deviceId) {
  const dev = state.devices.get(deviceId);
  if (!dev || dev.kind !== 'roku') return null;
  try {
    const xml = await httpText(`http://${dev.ip}:${ROKU_PORT}/query/media-player`, 3000);
    const playing = /state="(\w+)"/.exec(xml)?.[1] || null;
    const pos = parseInt(tag(xml, 'position') || '', 10);
    const dur = parseInt(tag(xml, 'duration') || '', 10);
    return {
      state: playing,
      position: Number.isFinite(pos) ? pos : null,
      duration: Number.isFinite(dur) ? dur : null,
    };
  } catch {
    return null;
  }
}

/* ---------- popup plumbing ---------- */

const snapshot = () => ({
  devices: [...state.devices.values()].sort((a, b) =>
    (a.alias || a.name).localeCompare(b.alias || b.name)
  ),
  scan: state.scan,
  session: state.session,
  settings: state.settings,
});

function broadcast() {
  chrome.runtime.sendMessage({ type: 'state', payload: snapshot() }).catch(() => {});
}

async function handle(msg) {
  await ready;
  switch (msg.type) {
    case 'getState':
      return { state: snapshot(), media: state.tabMedia.get(msg.tabId) || [] };
    case 'scan':
      runScan(msg.subnets || state.settings.subnets).catch(() => {});
      return {};
    case 'addDevice':
      return { device: await addManual(msg.ip) };
    case 'removeDevice':
      state.devices.delete(msg.id);
      if (state.session?.deviceId === msg.id) state.session = null;
      await saveDevices();
      broadcast();
      return {};
    case 'renameDevice': {
      const dev = state.devices.get(msg.id);
      if (dev) {
        dev.alias = String(msg.alias || '').trim() || undefined;
        await saveDevices();
        broadcast();
      }
      return {};
    }
    case 'cast':
      return castTo(msg.deviceId, msg.url, msg.title);
    case 'control':
      return control(msg.deviceId, msg.action);
    case 'status':
      return { status: await playbackStatus(msg.deviceId) };
    case 'setSubnets':
      state.settings.subnets = msg.subnets;
      await chrome.storage.local.set({ settings: state.settings });
      broadcast();
      return {};
    case 'clearSession':
      state.session = null;
      broadcast();
      return {};
    case 'state':
      return {};
    default:
      throw new Error(`Unknown message: ${msg.type}`);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handle(msg).then(
    (r) => sendResponse({ ok: true, ...r }),
    (e) => sendResponse({ ok: false, error: String(e?.message || e) })
  );
  return true;
});
