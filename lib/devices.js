// Device discovery, quick connect, state tracking, history, metrics
const fs = require('fs');
const path = require('path');
const C = require('./core');
const { data, save, log, adb, sh, sleep, isWifi, pool, WIFI_PORT } = C;

// ---------- adb list / info ----------
async function listAdb() {
  const r = await adb(['devices', '-l'], { timeout: 10000 });
  if (!r.ok) throw new Error('adb not available: ' + r.err);
  return r.out.split(/\r?\n/).slice(1).map((l) => l.trim()).filter((l) => l && !l.startsWith('*')).map((line) => {
    const [serial, state, ...rest] = line.split(/\s+/);
    const props = Object.fromEntries(rest.filter((p) => p.includes(':')).map((p) => p.split(':')));
    return { serial, state, model: (props.model || '').replace(/_/g, ' '), transport: isWifi(serial) ? 'wifi' : 'usb' };
  }).filter((d) => !d.serial.startsWith('emulator-'));
}

const infoCache = new Map();
async function deviceInfo(serial, force = false) {
  const c = infoCache.get(serial);
  if (c && !force && Date.now() - c.t < 20000) return c.info;
  const r = await sh(serial,
    'getprop ro.serialno; getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release; dumpsys battery | grep -m1 level; ip -f inet addr show wlan0 | grep -m1 inet',
    { timeout: 8000 });
  if (!r.ok) return c ? c.info : null;
  const L = r.out.split(/\r?\n/);
  const info = {
    hwSerial: (L[0] || '').trim(), manufacturer: (L[1] || '').trim(), model: (L[2] || '').trim(),
    android: (L[3] || '').trim(), battery: +((L[4] || '').match(/\d+/) || [null])[0],
    ip: ((L[5] || '').match(/inet (\d+\.\d+\.\d+\.\d+)/) || [])[1] || null,
  };
  infoCache.set(serial, { t: Date.now(), info });
  return info;
}

async function getIp(serial) {
  for (const cmd of ['ip -f inet addr show wlan0', 'ip route', 'ifconfig wlan0']) {
    const r = await sh(serial, cmd, { timeout: 6000 });
    if (!r.ok) continue;
    const m = r.out.match(/inet (?:addr:)?(\d+\.\d+\.\d+\.\d+)/) || r.out.match(/src (\d+\.\d+\.\d+\.\d+)/);
    if (m && !m[1].startsWith('127.')) return m[1];
  }
  return null;
}

async function connect(addr, tries = 3) {
  if (!addr.includes(':')) addr += ':' + WIFI_PORT;
  let last = '';
  for (let i = 0; i < tries; i++) {
    const r = await adb(['connect', addr], { timeout: 10000 });
    last = (r.out + r.err).trim();
    if (/connected to|already connected/i.test(last)) return { ok: true, msg: last };
    if (i < tries - 1) await sleep(1500);
  }
  return { ok: false, msg: last };
}

function remember(key, patch) {
  const prev = data.devices[key] || { tags: [] };
  data.devices[key] = { ...prev, ...patch, name: prev.name || patch.name || key, tags: prev.tags || [] };
  save();
  return data.devices[key];
}

// ---------- quick connect ----------
const busy = new Set();
async function quickConnectOne(serial) {
  if (busy.has(serial)) return { serial, ok: false, msg: 'already in progress' };
  busy.add(serial);
  try {
    const ip = await getIp(serial);
    if (!ip) return { serial, ok: false, msg: 'no Wi-Fi IP. Is the phone on Wi-Fi?' };
    const info = await deviceInfo(serial, true);
    const t = await adb(['-s', serial, 'tcpip', String(WIFI_PORT)], { timeout: 10000 });
    if (!t.ok && !/restarting/i.test(t.out)) return { serial, ok: false, msg: 'tcpip failed: ' + (t.err || t.out).trim() };
    await sleep(2000);
    const c = await connect(`${ip}:${WIFI_PORT}`, 4);
    if (!c.ok) return { serial, ok: false, msg: 'connect failed: ' + c.msg };
    remember((info && info.hwSerial) || serial, { name: info ? info.model : serial, model: info && info.model, ip, port: WIFI_PORT, lastSeen: Date.now() });
    log(`Quick connect ${serial} -> ${ip}:${WIFI_PORT}`);
    return { serial, ok: true, msg: `connected ${ip}:${WIFI_PORT}`, address: `${ip}:${WIFI_PORT}` };
  } finally { busy.delete(serial); }
}

async function quickConnect(serials) {
  const list = await listAdb();
  const usb = list.filter((d) => d.transport === 'usb');
  const unauthorized = usb.filter((d) => d.state === 'unauthorized').map((d) => ({ serial: d.serial, ok: false, msg: 'unauthorized: accept the USB debugging prompt on the phone' }));
  let targets = usb.filter((d) => d.state === 'device').map((d) => d.serial);
  if (serials && serials.length) targets = targets.filter((s) => serials.includes(s));
  const res = await pool(targets, quickConnectOne, 8);
  for (const r of res) if (!r.ok) log(`Quick connect ${r.serial} failed: ${r.msg}`, 'error');
  return [...res, ...unauthorized];
}

async function connectAndRemember(address) {
  const r = await connect(address);
  if (!r.ok) { log(`Connect ${address} failed: ${r.msg}`, 'error'); return r; }
  const a = address.includes(':') ? address : `${address}:${WIFI_PORT}`;
  const info = await deviceInfo(a, true);
  const [ip, port] = a.split(':');
  remember((info && info.hwSerial) || a, { name: info ? info.model : a, model: info && info.model, ip, port: +port, lastSeen: Date.now() });
  log(`Connected ${a}`);
  return r;
}

async function reconnectSaved() {
  const list = await listAdb();
  const connected = new Set(list.filter((d) => d.state === 'device').map((d) => d.serial));
  const onlineKeys = new Set(state.rows.filter((r) => r.state === 'device').map((r) => r.key));
  const targets = Object.entries(data.devices)
    .filter(([k, s]) => s.ip && !onlineKeys.has(k) && !connected.has(`${s.ip}:${s.port}`))
    .map(([, s]) => `${s.ip}:${s.port}`);
  for (const d of list) if (d.transport === 'wifi' && d.state === 'offline') await adb(['disconnect', d.serial]);
  const res = await pool(targets, async (a) => ({ serial: a, ...(await connect(a, 1)) }));
  const n = res.filter((r) => r.ok).length;
  if (targets.length) log(`Reconnect: ${n}/${targets.length} saved devices back online`);
  return res;
}

// ---------- history (state transitions) ----------
const HIST_FILE = path.join(C.DIRS.data, 'history.json');
let history = {};
try { history = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); } catch {}
let histDirty = false;
function addHistory(key, ev) {
  (history[key] = history[key] || []).push({ t: Date.now(), ...ev });
  if (history[key].length > 500) history[key].splice(0, history[key].length - 500);
  histDirty = true;
}
setInterval(() => { if (histDirty) { histDirty = false; fs.writeFile(HIST_FILE, JSON.stringify(history), () => {}); } }, 15000);
function drops24h(key) {
  const since = Date.now() - 86400000;
  return (history[key] || []).filter((e) => e.t > since && e.ev === 'down').length;
}

// ---------- metrics ----------
const METRICS_FILE = path.join(C.DIRS.data, 'metrics.json');
let metrics = {};
try { metrics = JSON.parse(fs.readFileSync(METRICS_FILE, 'utf8')); } catch {}
const cpuPrev = new Map();
setInterval(() => fs.writeFile(METRICS_FILE, JSON.stringify(metrics), () => {}), 300000);

async function sampleMetrics(serial, key) {
  const r = await sh(serial, 'head -1 /proc/stat; grep -E "MemTotal|MemAvailable" /proc/meminfo; df /data | tail -1; dumpsys battery; cat /proc/uptime; dumpsys wifi 2>/dev/null | grep -m1 -o "RSSI: -[0-9]*"', { timeout: 10000 });
  if (!r.ok && !r.out) return null;
  const o = r.out;
  const m = { t: Date.now() };
  const cpu = o.match(/^cpu\s+([\d\s]+)/m);
  if (cpu) {
    const v = cpu[1].trim().split(/\s+/).map(Number);
    const idle = v[3] + (v[4] || 0), total = v.reduce((a, b) => a + b, 0);
    const p = cpuPrev.get(key);
    if (p && total > p.total) m.cpu = Math.round(100 * (1 - (idle - p.idle) / (total - p.total)));
    cpuPrev.set(key, { idle, total });
  }
  const mt = +(o.match(/MemTotal:\s+(\d+)/) || [])[1], ma = +(o.match(/MemAvailable:\s+(\d+)/) || [])[1];
  if (mt) m.mem = Math.round(100 * (1 - ma / mt));
  const df = o.match(/^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%/m);
  if (df) { m.storage = Math.round(100 * (+df[2] / +df[1])); m.freeGb = +(+df[3] / 1048576).toFixed(1); }
  const g = (re) => { const x = o.match(re); return x ? +x[1] : undefined; };
  m.batt = g(/^\s*level:\s*(\d+)/m);
  const temp = g(/temperature:\s*(\d+)/); if (temp !== undefined) m.temp = temp / 10;
  m.health = g(/health:\s*(\d+)/);
  m.charging = /AC powered: true|USB powered: true|Wireless powered: true/.test(o) || g(/status:\s*(\d+)/) === 2;
  const up = o.match(/^(\d+)\.\d+\s+\d+/m); if (up) m.uptime = +up[1];
  m.rssi = g(/RSSI: (-\d+)/);
  const arr = (metrics[key] = metrics[key] || []);
  arr.push(m);
  const maxPts = Math.ceil(86400 / (data.settings.metricsIntervalSec || 60));
  if (arr.length > maxPts) arr.splice(0, arr.length - maxPts);
  return m;
}
const latest = (key) => { const a = metrics[key]; return a && a.length ? a[a.length - 1] : null; };

// ---------- live state ----------
const state = { rows: [], updated: 0, adbOk: true, adbError: '' };
const status = new Map(); // key -> {online, downSince, alerted}
let knownUsb = null;
const hooks = { onDown: [], onUp: [], onDropAlert: [], onNewUsb: [] };

async function poll() {
  let list;
  try { list = await listAdb(); state.adbOk = true; state.adbError = ''; } catch (e) { state.adbOk = false; state.adbError = e.message; return; }
  const online = list.filter((d) => d.state === 'device');
  const infos = await pool(online, (d) => deviceInfo(d.serial));
  const rows = list.map((d) => {
    const info = d.state === 'device' ? infos[online.indexOf(d)] : null;
    const key = (info && info.hwSerial) || d.serial;
    const saved = data.devices[key];
    if (saved && d.transport === 'wifi' && d.state === 'device') {
      saved.lastSeen = Date.now();
      const [ip, port] = d.serial.split(':');
      if (port && /^\d+$/.test(port) && (saved.ip !== ip || saved.port !== +port)) { saved.ip = ip; saved.port = +port; save(); }
    }
    return { key, serial: d.serial, state: d.state, transport: d.transport, name: saved ? saved.name : '', tags: saved ? saved.tags || [] : [],
      model: (info && info.model) || d.model, manufacturer: info ? info.manufacturer : '', android: info ? info.android : '',
      battery: info ? info.battery : null, ip: info ? info.ip : null, saved: !!saved };
  });
  for (const [key, s] of Object.entries(data.devices)) {
    if (rows.some((r) => r.key === key)) continue;
    rows.push({ key, serial: s.ip ? `${s.ip}:${s.port}` : key, state: 'disconnected', transport: 'wifi', name: s.name, tags: s.tags || [], model: s.model || '', android: '', battery: null, ip: s.ip, saved: true, lastSeen: s.lastSeen });
  }
  for (const r of rows) { r.metrics = latest(r.key); r.drops24h = drops24h(r.key); }
  state.rows = rows; state.updated = Date.now();

  // transitions
  const keys = new Set(rows.map((r) => r.key));
  for (const key of keys) {
    const isOn = rows.some((r) => r.key === key && r.state === 'device');
    const st = status.get(key);
    if (!st) { status.set(key, { online: isOn, downSince: isOn ? null : Date.now(), alerted: !isOn }); if (isOn) addHistory(key, { ev: 'up' }); continue; }
    if (st.online !== isOn) {
      st.online = isOn;
      addHistory(key, { ev: isOn ? 'up' : 'down' });
      if (isOn) { const wasAlerted = st.alerted; st.downSince = null; st.alerted = false; hooks.onUp.forEach((f) => f(key, wasAlerted)); }
      else { st.downSince = Date.now(); hooks.onDown.forEach((f) => f(key)); }
    }
    if (!isOn && !st.alerted && data.devices[key] && Date.now() - st.downSince > data.settings.alerts.dropAfterSec * 1000) {
      st.alerted = true; hooks.onDropAlert.forEach((f) => f(key));
    }
  }
  // keys that vanished completely, e.g. unplugged USB-only phones
  for (const [key, st] of status) if (!keys.has(key)) { if (st.online) addHistory(key, { ev: 'down' }); status.delete(key); }

  // new USB devices for auto quick connect
  const usb = list.filter((d) => d.transport === 'usb' && d.state === 'device').map((d) => d.serial);
  if (knownUsb) { const fresh = usb.filter((s) => !knownUsb.has(s)); if (fresh.length) hooks.onNewUsb.forEach((f) => f(fresh)); }
  knownUsb = new Set(usb);
}

/** One online serial per key; prefer Wi-Fi. */
function onlineByKey() {
  const m = new Map();
  for (const r of state.rows) if (r.state === 'device' && (!m.has(r.key) || r.transport === 'wifi')) m.set(r.key, r.serial);
  return m;
}
/** target: {type:'all'|'tags'|'devices', tags, keys} -> online serials */
function resolveTarget(target = { type: 'all' }) {
  const m = onlineByKey();
  if (target.type === 'tags') {
    const want = new Set(target.tags || []);
    return [...m].filter(([k]) => (data.devices[k]?.tags || []).some((t) => want.has(t))).map(([, s]) => s);
  }
  if (target.type === 'devices') return (target.keys || []).map((k) => m.get(k)).filter(Boolean);
  return [...m.values()];
}
const keyOf = (serial) => (state.rows.find((r) => r.serial === serial) || {}).key || serial;

module.exports = {
  listAdb, deviceInfo, connect, connectAndRemember, quickConnect, quickConnectOne, reconnectSaved, remember, poll, state, hooks,
  history, metrics, sampleMetrics, latest, onlineByKey, resolveTarget, keyOf,
};
