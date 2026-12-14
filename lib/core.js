// Shared core: config, persistence, logging, audit, adb helpers, tasks
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const { execFile, spawn } = require('child_process');

const RT = require('./runtime');

const ROOT = RT.APP_DIR;
const DATA_DIR = RT.config.dataDir;
const DIRS = { data: DATA_DIR, apks: path.join(DATA_DIR, 'apks'), crash: path.join(DATA_DIR, 'crashlogs') };
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

const ADB = RT.resolveAdb();
const ADB_ENV = { ...process.env, ADB_MDNS_OPENSCREEN: process.env.ADB_MDNS_OPENSCREEN || '1' };
const WIFI_PORT = 5555;
const bus = new EventEmitter();
bus.setMaxListeners(0);

// ---------- persistence ----------
const DEFAULTS = {
  devices: {},
  presets: [
    { id: 'p1', name: 'Model', cmd: 'getprop ro.product.model' },
    { id: 'p2', name: 'Battery', cmd: 'dumpsys battery | grep -E "level|temperature|status"' },
    { id: 'p3', name: 'Screen on', cmd: 'input keyevent KEYCODE_WAKEUP' },
    { id: 'p4', name: 'Home', cmd: 'input keyevent KEYCODE_HOME' },
  ],
  jobs: [],
  watch: [],
  apks: [],
  settings: {
    autoQuickConnect: false,
    autoReconnect: true,
    metricsIntervalSec: 60,
    alerts: {
      webhooks: [], // {type: discord|slack|generic, url}
      email: { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', from: '', to: '' },
      events: { drop: true, recovered: true, overheat: true, crash: true, storage: true, battery: false },
      dropAfterSec: 60, tempMax: 45, battLow: 15, storageLowPct: 10, cooldownMin: 15,
    },
    charge: { enabled: false, stopAt: 80, startAt: 40,
      stopCmd: 'echo 0 > /sys/class/power_supply/battery/charging_enabled',
      startCmd: 'echo 1 > /sys/class/power_supply/battery/charging_enabled', useSu: true },
    setup: { screenTimeoutSec: 600, stayAwake: true, brightnessMin: true, animationsOff: true, extraCmds: '', apkIds: [] },
  },
};
function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) out[k] = k in base ? deepMerge(base[k], over[k]) : over[k];
  return out;
}
const DATA_FILE = path.join(DATA_DIR, 'data.json');
let data;
try { data = deepMerge(DEFAULTS, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch { data = deepMerge(DEFAULTS, {}); }
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, DATA_FILE);
  }, 300);
}
const uid = () => crypto.randomBytes(5).toString('hex');

// ---------- log ----------
const logs = [];
function log(msg, level = 'info') {
  const e = { t: Date.now(), level, msg };
  logs.push(e); if (logs.length > 1000) logs.shift();
  console.log(`[${new Date(e.t).toLocaleTimeString()}] ${level.toUpperCase()} ${msg}`);
  bus.emit('log', e);
}

// ---------- audit ----------
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
const SECRET_KEYS = /pass|token|secret/i;
function sanitize(v, depth = 0) {
  if (typeof v === 'string') return v.length > 2000 ? v.slice(0, 2000) + '…' : v;
  if (Array.isArray(v)) return v.length > 200 ? [...v.slice(0, 200).map((x) => sanitize(x, depth + 1)), `…+${v.length - 200}`] : v.map((x) => sanitize(x, depth + 1));
  if (v && typeof v === 'object' && depth < 5) {
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = SECRET_KEYS.test(k) ? (x ? '***' : '') : sanitize(x, depth + 1);
    return o;
  }
  return v;
}
function audit(actor, action, details, ok = true, error) {
  const e = { t: Date.now(), actor, action, ok, details: sanitize(details) };
  if (error) e.error = String(error).slice(0, 500);
  fs.appendFile(AUDIT_FILE, JSON.stringify(e) + '\n', () => {});
}
function readAudit({ q = '', limit = 500, before = Infinity } = {}) {
  let lines = [];
  try { lines = fs.readFileSync(AUDIT_FILE, 'utf8').split('\n'); } catch {}
  const out = []; q = q.toLowerCase();
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    if (!lines[i]) continue;
    if (q && !lines[i].toLowerCase().includes(q)) continue;
    try { const e = JSON.parse(lines[i]); if (e.t < before) out.push(e); } catch {}
  }
  return out;
}

// ---------- adb ----------
function adb(args, { timeout = 15000, encoding = 'utf8', maxBuffer = 64 << 20 } = {}) {
  return new Promise((resolve) => {
    execFile(ADB, args, { timeout, encoding, maxBuffer, windowsHide: true, env: ADB_ENV }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, out: stdout, err: (stderr || (err && !stderr ? err.message : '') || '').toString() });
    });
  });
}
const sh = (serial, cmd, opts) => adb(['-s', serial, 'shell', cmd], opts);
function adbStream(args, onData, { timeout = 120000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(ADB, args, { windowsHide: true, env: ADB_ENV });
    const kill = setTimeout(() => { onData('\n[timeout]\n'); p.kill(); }, timeout);
    p.stdout.on('data', (c) => onData(c.toString()));
    p.stderr.on('data', (c) => onData(c.toString()));
    p.on('error', (e) => { clearTimeout(kill); onData(e.message); resolve({ ok: false }); });
    p.on('close', (code) => { clearTimeout(kill); resolve({ ok: code === 0, code }); });
  });
}
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // shell quote
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isWifi = (serial) => /^[\d.]+:\d+$/.test(serial) || serial.includes('._adb-tls-connect.');

async function pool(items, fn, n = 16) {
  const results = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; results[k] = await fn(items[k], k); }
  }));
  return results;
}

// ---------- tasks: long-running bulk jobs with live per-device output ----------
const tasks = new Map();
let taskSeq = 0;
function snapshot(t) { return { ...t, devices: t.devices.map((d) => ({ ...d })) }; }
function emitTask(t, now) {
  if (now) { clearTimeout(t._timer); t._timer = null; bus.emit('task', snapshot(strip(t))); return; }
  if (t._timer) return;
  t._timer = setTimeout(() => { t._timer = null; bus.emit('task', snapshot(strip(t))); }, 250);
}
function strip(t) { const { _timer, ...rest } = t; return rest; }
/**
 * worker(serial, append) -> truthy ok / false fail. Throw = fail.
 * opts.stages: array of serial arrays run in order; stop when a stage fail % > stopOnFailPct.
 */
function createTask(title, serials, worker, { concurrency = 16, stages, stopOnFailPct = 100, actor = 'panel' } = {}) {
  const id = ++taskSeq;
  const stageList = stages || [serials];
  const t = { id, title, actor, created: Date.now(), ended: null, status: 'running', devices: [] };
  stageList.forEach((st, si) => st.forEach((s) => t.devices.push({ serial: s, stage: si, status: 'pending', out: '' })));
  tasks.set(id, t);
  while (tasks.size > 60) tasks.delete(tasks.keys().next().value);
  emitTask(t, true);
  (async () => {
    for (let si = 0; si < stageList.length; si++) {
      const group = t.devices.filter((d) => d.stage === si);
      await pool(group, async (d) => {
        d.status = 'running'; emitTask(t);
        const append = (txt) => { d.out += txt; if (d.out.length > 60000) d.out = d.out.slice(-50000); emitTask(t); };
        try { d.status = (await worker(d.serial, append)) === false ? 'fail' : 'ok'; } catch (e) { append('\n' + e.message); d.status = 'fail'; }
        emitTask(t);
      }, concurrency);
      const failed = group.filter((d) => d.status === 'fail').length;
      if (group.length && (failed / group.length) * 100 > stopOnFailPct && si < stageList.length - 1) {
        t.devices.filter((d) => d.stage > si).forEach((d) => { d.status = 'skipped'; d.out = `stage ${si + 1} failed ${failed}/${group.length}, rollout halted`; });
        log(`Task "${title}" halted after stage ${si + 1}: ${failed}/${group.length} failed`, 'warn');
        break;
      }
    }
    t.status = 'done'; t.ended = Date.now();
    const ok = t.devices.filter((d) => d.status === 'ok').length;
    log(`Task "${title}" done: ${ok}/${t.devices.length} ok`);
    emitTask(t, true);
  })();
  return strip(t);
}

module.exports = {
  ROOT, DIRS, ADB, ADB_ENV, WIFI_PORT, bus, data, save, uid, log, logs, audit, readAudit,
  adb, sh, adbStream, q, sleep, isWifi, pool, tasks, createTask, strip,
};
