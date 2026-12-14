// ADB Farm Panel - zero-dependency Node server
// Run: node server.js, or the standalone .exe.
// Settings: config.json next to the app, or env PORT, HOST, TOKEN, ADB, TLS_CERT, TLS_KEY, DATA_DIR, SCRCPY_SERVER, SCRCPY_VERSION
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const C = require('./lib/core');
const D = require('./lib/devices');
const A = require('./lib/automation');
const live = require('./lib/live');
const wsLib = require('./lib/ws');
const qr = require('./lib/qr');
const { apkInfo } = require('./lib/apk');
const { alert } = require('./lib/alerts');
const { data, save, log, logs, audit, adb, sh, q, sleep, pool, createTask, tasks, strip, bus, DIRS, ADB, ADB_ENV } = C;

const RT = require('./lib/runtime');
const { port: PORT, host: HOST, token: TOKEN } = RT.config;
const PUBLIC_FILES = new Set(['index.html', 'app.js', 'live.js', 'pages.js']);

// ---------- helpers ----------
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
function readBody(req, limit = 1024 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
const need = (v, msg) => { if (!v || (Array.isArray(v) && !v.length)) throw new Error(msg); return v; };
const serialsOf = (b) => need(b.serials, 'select devices first');
const tmpFile = (ext) => path.join(os.tmpdir(), `adbpanel-${crypto.randomBytes(6).toString('hex')}${ext}`);
function publicSettings() {
  const s = JSON.parse(JSON.stringify(data.settings));
  if (s.alerts.email.pass) s.alerts.email.pass = '***';
  return s;
}

// ---------- pairing (Android 11+ wireless debugging) ----------
let qrPair = null; // {name, pass, status, msg, started}
async function mdnsServices() {
  const r = await adb(['mdns', 'services'], { timeout: 5000 });
  return r.out.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 3 && /:\d+$/.test(p[2])).map(([name, type, addr]) => ({ name, type, addr }));
}
async function afterPair(ip) {
  // find the phone's connect service, connect, then move it to stable port 5555
  for (let i = 0; i < 15; i++) {
    const svc = (await mdnsServices()).filter((s) => s.type.startsWith('_adb-tls-connect') && (!ip || s.addr.startsWith(ip + ':')));
    for (const s of svc) {
      const c = await D.connect(s.addr, 1);
      if (c.ok) { const r = await D.quickConnectOne(s.addr); return r.ok ? `connected ${r.address}` : `paired and connected at ${s.addr}, but switching to 5555 failed: ${r.msg}`; }
    }
    await sleep(1000);
  }
  return 'paired. The phone did not advertise a connect address; enter its IP:port from the Wireless debugging screen.';
}
async function qrPairLoop(p) {
  while (qrPair === p && Date.now() - p.started < 180000) {
    const svc = (await mdnsServices()).find((s) => s.name === p.name && s.type.startsWith('_adb-tls-pairing'));
    if (svc) {
      p.status = 'pairing'; p.msg = `found phone at ${svc.addr}`;
      const r = await adb(['pair', svc.addr, p.pass], { timeout: 20000 });
      if (!/Successfully paired/i.test(r.out + r.err)) { p.status = 'error'; p.msg = (r.out + r.err).trim(); log('QR pair failed: ' + p.msg, 'error'); return; }
      p.status = 'connecting'; p.msg = 'paired, connecting…';
      p.msg = await afterPair(svc.addr.split(':')[0]);
      p.status = 'done';
      log('QR pairing: ' + p.msg);
      audit('pairing', 'qr-pair', { addr: svc.addr, result: p.msg });
      return;
    }
    await sleep(1500);
  }
  if (qrPair === p && p.status === 'waiting') { p.status = 'expired'; p.msg = 'no phone scanned the code within 3 minutes'; }
}

// ---------- file listing ----------
function parseLs(out, dir) {
  const items = [];
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^([dlcbsp-][rwxsStT-]{9})\S*\s+\d+\s+\S+\s+\S+\s+(\d+(?:,\s*\d+)?)?\s*(\d{4}-\d\d-\d\d \d\d:\d\d)\s+(.+)$/);
    if (!m) continue;
    let name = m[4], link = null;
    if (m[1][0] === 'l') { const i = name.indexOf(' -> '); if (i > 0) { link = name.slice(i + 4); name = name.slice(0, i); } }
    if (name === '.' || name === '..') continue;
    items.push({ name, type: m[1][0] === 'd' ? 'dir' : m[1][0] === 'l' ? 'link' : 'file', size: +(m[2] || 0), mtime: m[3], perms: m[1], link, path: path.posix.join(dir, name) });
  }
  return items.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
}

// ---------- routes ----------
// Handlers get (body, ctx). POST handlers are audited automatically.
const routes = {
  'GET /api/state': () => ({ devices: D.state.rows, updated: D.state.updated, adbOk: D.state.adbOk, adbError: D.state.adbError, settings: publicSettings(), scrcpy: !!live.SCRCPY, presets: data.presets, jobs: data.jobs, watch: data.watch, apks: data.apks }),
  'GET /api/logs': () => logs.slice(-300),
  'GET /api/tasks': () => [...tasks.values()].reverse().map((t) => ({ ...strip(t), devices: t.devices.map((d) => ({ serial: d.serial, status: d.status, stage: d.stage })) })),
  'GET /api/task': (b, { url }) => { const t = tasks.get(+url.searchParams.get('id')); if (!t) throw new Error('no such task'); return strip(t); },
  'GET /api/audit': (b, { url }) => C.readAudit({ q: url.searchParams.get('q') || '', limit: Math.min(2000, +url.searchParams.get('limit') || 500), before: +url.searchParams.get('before') || Infinity }),
  'GET /api/metrics': (b, { url }) => ({ series: D.metrics[url.searchParams.get('key')] || [], history: (D.history[url.searchParams.get('key')] || []).slice(-200) }),

  // connection
  'POST /api/quick-connect': async (b) => ({ results: await D.quickConnect(b.serials) }),
  'POST /api/connect': async (b) => {
    if (!/^[\w.\-]+(:\d+)?$/.test(b.address || '')) throw new Error('bad address');
    return D.connectAndRemember(b.address);
  },
  'POST /api/disconnect': async (b) => ({ results: await pool(serialsOf(b), async (s) => ({ serial: s, ...(await adb(['disconnect', s])) })) }),
  'POST /api/reconnect': async () => ({ results: await D.reconnectSaved() }),
  'POST /api/forget': async (b) => {
    for (const k of b.keys || []) { const s = data.devices[k]; if (s) { if (s.ip) await adb(['disconnect', `${s.ip}:${s.port}`]); delete data.devices[k]; } }
    save(); return { ok: true };
  },
  'POST /api/device/update': (b) => {
    need(b.key, 'key required');
    if (!data.devices[b.key]) {
      const [ip, port] = C.isWifi(b.serial || '') && !b.serial.includes('_adb') ? b.serial.split(':') : [null, C.WIFI_PORT];
      data.devices[b.key] = { name: '', ip, port: +port, tags: [] };
    }
    const d = data.devices[b.key];
    if (b.name !== undefined) d.name = String(b.name).slice(0, 64);
    if (b.tags !== undefined) d.tags = [...new Set(b.tags.map((t) => String(t).trim().slice(0, 32)).filter(Boolean))];
    save(); return { ok: true };
  },
  'POST /api/tags/bulk': (b) => {
    for (const k of need(b.keys, 'select devices')) {
      const row = D.state.rows.find((r) => r.key === k);
      if (!data.devices[k]) data.devices[k] = { name: '', ip: row && row.transport === 'wifi' ? row.serial.split(':')[0] : null, port: C.WIFI_PORT, tags: [] };
      const t = new Set(data.devices[k].tags || []);
      (b.add || []).forEach((x) => x && t.add(String(x).trim()));
      (b.remove || []).forEach((x) => t.delete(x));
      data.devices[k].tags = [...t];
    }
    save(); return { ok: true };
  },

  // bulk actions -> tasks
  'POST /api/action': (b, { actor }) => {
    const fn = A.actions[b.type];
    if (!fn) throw new Error('unknown action');
    return fn(serialsOf(b), b, null, actor);
  },
  'POST /api/script': async (b, { actor }) => {
    const script = need(b.script, 'empty script').replace(/\r\n/g, '\n');
    const tmp = tmpFile('.sh');
    fs.writeFileSync(tmp, script);
    const remote = '/data/local/tmp/panel_script.sh';
    const t = createTask(`Script: ${b.name || script.split('\n')[0].slice(0, 40)}`, serialsOf(b), async (s, out) => {
      const p = await adb(['-s', s, 'push', tmp, remote]);
      if (!p.ok) { out(p.err); return false; }
      return (await C.adbStream(['-s', s, 'shell', `sh ${remote}; e=$?; rm -f ${remote}; exit $e`], out, { timeout: (+b.timeoutSec || 600) * 1000 })).ok;
    }, { actor });
    setTimeout(() => fs.unlink(tmp, () => {}), 30 * 60000);
    return t;
  },
  'POST /api/rollout': (b, { actor }) => {
    const stages = need(b.stages, 'add at least one stage').map((st) => D.resolveTarget(st)).filter((s) => s.length);
    // a device in several stages only installs once, in its first stage
    const seen = new Set();
    const uniq = stages.map((s) => s.filter((x) => !seen.has(x) && seen.add(x))).filter((s) => s.length);
    need(uniq, 'no online devices in those stages');
    return A.actions.install(uniq.flat(), b, `Rollout ${(data.apks.find((a) => a.id === b.apkId) || {}).label || ''}`, actor, uniq, +b.stopOnFailPct || 20);
  },

  // apk library
  'GET /api/apks/versions': async (b, { url }) => {
    const apk = data.apks.find((a) => a.id === url.searchParams.get('id'));
    if (!apk || !apk.pkg) throw new Error('unknown APK');
    const m = D.onlineByKey();
    const res = await pool([...m], async ([key, serial]) => {
      const r = await sh(serial, `dumpsys package ${q(apk.pkg)} | grep -m2 -E "versionName|versionCode"`, { timeout: 10000 });
      return { key, serial, versionName: (r.out.match(/versionName=(\S+)/) || [])[1] || null, versionCode: +(r.out.match(/versionCode=(\d+)/) || [])[1] || null };
    });
    return res;
  },
  'POST /api/apks/delete': (b) => {
    const i = data.apks.findIndex((a) => a.id === b.id);
    if (i < 0) throw new Error('not found');
    fs.unlink(path.join(DIRS.apks, data.apks[i].file), () => {});
    data.apks.splice(i, 1);
    data.settings.setup.apkIds = data.settings.setup.apkIds.filter((x) => x !== b.id);
    save(); return { ok: true };
  },

  // apps
  'GET /api/apps': async (b, { url }) => {
    const serial = need(url.searchParams.get('serial'), 'serial required');
    const flag = url.searchParams.get('all') === '1' ? '' : '-3';
    const r = await sh(serial, `pm list packages ${flag}; echo ---; pm list packages -d; echo ---; ps -A -o NAME 2>/dev/null || ps`, { timeout: 15000 });
    const [pk, dis, ps] = r.out.split('---');
    const disabled = new Set((dis || '').match(/package:\S+/g)?.map((x) => x.slice(8)) || []);
    const running = new Set((ps || '').split(/\s+/));
    return ((pk || '').match(/package:\S+/g) || []).map((x) => x.slice(8)).sort().map((p) => ({ pkg: p, running: running.has(p), disabled: disabled.has(p) }));
  },
  'POST /api/apps/action': (b, { actor }) => {
    const pkg = need(b.pkg, 'package required');
    if (!/^[\w.]+$/.test(pkg)) throw new Error('bad package name');
    const perm = b.perm && /^[\w.]+$/.test(b.perm) ? b.perm : null;
    const cmds = {
      uninstall: `pm uninstall ${pkg}`, clear: `pm clear ${pkg}`, stop: `am force-stop ${pkg}`,
      launch: `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, disable: `pm disable-user --user 0 ${pkg}`, enable: `pm enable ${pkg}`,
      grant: perm && `pm grant ${pkg} ${perm}`, revoke: perm && `pm revoke ${pkg} ${perm}`,
      grantAll: `for p in $(dumpsys package ${pkg} | sed -n '/requested permissions:/,/install permissions:/p' | grep -o 'android.permission.[A-Z_]*'); do pm grant ${pkg} $p 2>/dev/null && echo "granted $p"; done; true`,
    };
    const cmd = need(cmds[b.action], 'bad action or missing permission');
    return createTask(`${b.action} ${pkg}${perm ? ' ' + perm : ''}`, serialsOf(b), async (s, out) => {
      const r = await sh(s, cmd, { timeout: 60000 });
      out((r.out + r.err).trim() || (r.ok ? 'ok' : 'failed'));
      return r.ok && !/Failure|Exception|Error:/i.test(r.out + r.err);
    }, { actor });
  },

  // files
  'GET /api/files': async (b, { url }) => {
    const serial = need(url.searchParams.get('serial'), 'serial required');
    const dir = url.searchParams.get('path') || '/sdcard';
    const r = await sh(serial, `ls -la ${q(dir.endsWith('/') ? dir : dir + '/')}`, { timeout: 15000 });
    if (!r.ok && !r.out) throw new Error((r.err || 'ls failed').trim());
    return { path: dir, items: parseLs(r.out, dir), error: r.ok ? null : r.err.trim() };
  },
  'POST /api/files/delete': async (b) => { const r = await sh(need(b.serial, 'serial'), `rm -rf ${q(need(b.path, 'path'))}`); if (!r.ok) throw new Error(r.err || r.out); return { ok: true }; },
  'POST /api/files/mkdir': async (b) => { const r = await sh(need(b.serial, 'serial'), `mkdir -p ${q(need(b.path, 'path'))}`); if (!r.ok) throw new Error(r.err || r.out); return { ok: true }; },

  // crash logs
  'GET /api/crashlogs': () => fs.readdirSync(DIRS.crash).filter((f) => f.endsWith('.txt')).sort().reverse().slice(0, 500).map((f) => ({ file: f, size: fs.statSync(path.join(DIRS.crash, f)).size })),
  'GET /api/crashlogs/view': (b, { url }) => ({ text: fs.readFileSync(path.join(DIRS.crash, path.basename(url.searchParams.get('file') || ''))).toString() }),
  'POST /api/crashlogs/save': async (b) => ({ file: await A.saveCrashLog(need(b.serial, 'serial'), D.keyOf(b.serial), b.pkg, 'manual save') }),
  'POST /api/crashlogs/delete': (b) => { fs.unlinkSync(path.join(DIRS.crash, path.basename(need(b.file, 'file')))); return { ok: true }; },
  'POST /api/logcat/clear': async (b) => ({ results: await pool(serialsOf(b), async (s) => ({ serial: s, ...(await sh(s, 'logcat -c')) })) }),

  // presets, jobs, watchdog
  'POST /api/presets/save': (b) => {
    const p = { id: b.id || C.uid(), name: need(b.name, 'name required').slice(0, 40), cmd: need(b.cmd, 'command required') };
    const i = data.presets.findIndex((x) => x.id === p.id);
    if (i >= 0) data.presets[i] = p; else data.presets.push(p);
    save(); return p;
  },
  'POST /api/presets/delete': (b) => { data.presets = data.presets.filter((p) => p.id !== b.id); save(); return { ok: true }; },
  'POST /api/jobs/save': (b) => {
    const j = { id: b.id || C.uid(), name: need(b.name, 'name required'), enabled: !!b.enabled, action: need(b.action, 'action'), target: b.target || { type: 'all' }, schedule: need(b.schedule, 'schedule') };
    const old = data.jobs.find((x) => x.id === j.id);
    j.lastRun = old ? old.lastRun : null; j.lastResult = old ? old.lastResult : null;
    j.nextRun = A.nextRun(j);
    if (old) Object.assign(old, j); else data.jobs.push(j);
    save(); return j;
  },
  'POST /api/jobs/delete': (b) => { data.jobs = data.jobs.filter((j) => j.id !== b.id); save(); return { ok: true }; },
  'POST /api/jobs/run': (b, { actor }) => { const j = data.jobs.find((x) => x.id === b.id); if (!j) throw new Error('no such job'); return A.runJob(j, actor) || { error: 'no online devices for this job' }; },
  'POST /api/watch/save': (b) => {
    if (!/^[\w.]+$/.test(b.pkg || '')) throw new Error('bad package name');
    const w = { id: b.id || C.uid(), pkg: b.pkg, tags: b.tags || [], enabled: !!b.enabled, restartOnAnr: b.restartOnAnr !== false };
    const i = data.watch.findIndex((x) => x.id === w.id);
    if (i >= 0) data.watch[i] = w; else data.watch.push(w);
    save(); return w;
  },
  'POST /api/watch/delete': (b) => { data.watch = data.watch.filter((w) => w.id !== b.id); save(); return { ok: true }; },

  // settings + alerts
  'POST /api/settings': (b) => {
    const merge = (t, s) => { for (const [k, v] of Object.entries(s)) { if (v && typeof v === 'object' && !Array.isArray(v) && t[k] && typeof t[k] === 'object') merge(t[k], v); else if (!(k === 'pass' && v === '***')) t[k] = v; } };
    merge(data.settings, b);
    save(); return publicSettings();
  },
  'POST /api/alerts/test': async () => alert('test', 'panel', 'Test alert from ADB Farm Panel.', { force: true }),

  // pairing + adb server
  'GET /api/mdns': async () => { const r = await adb(['mdns', 'check'], { timeout: 5000 }); return { ok: /mdns daemon version/i.test(r.out), msg: (r.out + r.err).trim() }; },
  'POST /api/adb/restart': async () => {
    await adb(['kill-server'], { timeout: 10000 });
    const r = await adb(['start-server'], { timeout: 20000 });
    log('adb server restarted with mDNS enabled');
    setTimeout(() => D.reconnectSaved().catch(() => {}), 2000);
    return { ok: r.ok, msg: (r.out + r.err).trim() };
  },
  'POST /api/pair': async (b) => {
    if (!/^[\w.\-]+:\d+$/.test(b.address || '') || !/^\d{6}$/.test(b.code || '')) throw new Error('need pairing IP:port and the 6-digit code');
    const r = await adb(['pair', b.address, b.code], { timeout: 20000 });
    const msg = (r.out + r.err).trim();
    if (!/Successfully paired/i.test(msg)) throw new Error(msg || 'pairing failed');
    let result = 'paired';
    if (b.connectAddress && /^[\w.\-]+:\d+$/.test(b.connectAddress)) {
      const c = await D.connect(b.connectAddress, 2);
      if (!c.ok) result = 'paired, but connect failed: ' + c.msg;
      else { const qcr = await D.quickConnectOne(b.connectAddress); result = qcr.ok ? `connected ${qcr.address}` : `connected at ${b.connectAddress}; switching to 5555 failed: ${qcr.msg}`; }
    } else result = await afterPair(b.address.split(':')[0]);
    log('Pairing: ' + result);
    return { ok: true, msg: result };
  },
  'POST /api/pair/qr': () => {
    const p = { name: `adbpanel-${crypto.randomBytes(3).toString('hex')}`, pass: String(crypto.randomInt(1e9, 1e10)), status: 'waiting', msg: 'scan with Wireless debugging > Pair device with QR code', started: Date.now() };
    qrPair = p;
    qrPairLoop(p).catch((e) => { p.status = 'error'; p.msg = e.message; });
    return { name: p.name, svg: qr.svg(`WIFI:T:ADB;S:${p.name};P:${p.pass};;`), status: p.status, msg: p.msg };
  },
  'GET /api/pair/qr': () => (qrPair ? { name: qrPair.name, status: qrPair.status, msg: qrPair.msg } : { status: 'none' }),

  // mirror input
  'POST /api/mirror': async (b) => { await live.mirror(serialsOf(b), need(b.gesture, 'gesture')); return { ok: true }; },
};
const QUIET = new Set(['POST /api/mirror']); // audited in batches below
let mirrorAudit = null;

// raw-body uploads
async function upload(req, res, url, actor) {
  const kind = url.pathname;
  const buf = await readBody(req);
  if (kind === '/api/apks') {
    const info = apkInfo(buf);
    const id = C.uid();
    const file = `${id}.apk`;
    fs.writeFileSync(path.join(DIRS.apks, file), buf);
    const entry = { id, file, label: url.searchParams.get('label') || url.searchParams.get('name') || info.pkg || file, origName: url.searchParams.get('name'), pkg: info.pkg || null, versionName: info.versionName || null, versionCode: info.versionCode || null, size: buf.length, added: Date.now(), sha256: crypto.createHash('sha256').update(buf).digest('hex') };
    data.apks.push(entry); save();
    log(`APK library: added ${entry.label} ${entry.versionName || ''}`);
    audit(actor, 'apk-upload', { id, name: entry.origName, pkg: entry.pkg, versionName: entry.versionName, size: buf.length, sha256: entry.sha256 });
    return send(res, 200, entry);
  }
  if (kind === '/api/files/push') {
    const serials = (url.searchParams.get('serials') || '').split(',').filter(Boolean);
    const dir = url.searchParams.get('dir') || '/sdcard/Download';
    const name = path.basename(url.searchParams.get('name') || 'upload.bin');
    const tmp = tmpFile(path.extname(name));
    fs.writeFileSync(tmp, buf);
    audit(actor, 'file-push', { serials, dir, name, size: buf.length });
    const t = createTask(`Push ${name} → ${dir}`, serials, async (s, out) => (await C.adbStream(['-s', s, 'push', tmp, path.posix.join(dir, name)], out, { timeout: 600000 })).ok, { actor, concurrency: 8 });
    setTimeout(() => fs.unlink(tmp, () => {}), 60 * 60000);
    return send(res, 200, t);
  }
  send(res, 404, { error: 'not found' });
}

function streamPull(res, serial, p) {
  const proc = spawn(ADB, ['-s', serial, 'exec-out', `cat ${q(p)}`], { windowsHide: true, env: ADB_ENV });
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${path.posix.basename(p).replace(/"/g, '')}"` });
  proc.stdout.pipe(res);
  res.on('close', () => proc.kill());
}

function screenshot(res, serial) {
  const p = spawn(ADB, ['-s', serial, 'exec-out', 'screencap', '-p'], { windowsHide: true, env: ADB_ENV });
  const chunks = [];
  const kill = setTimeout(() => p.kill(), 15000);
  p.stdout.on('data', (c) => chunks.push(c));
  p.on('close', () => {
    clearTimeout(kill);
    const b = Buffer.concat(chunks);
    if (b.length > 8 && b[0] === 0x89) send(res, 200, b, 'image/png'); else send(res, 500, { error: 'screencap failed' });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const actor = { ip: req.socket.remoteAddress, ua: (req.headers['user-agent'] || '').slice(0, 120) };
  try {
    if (!url.pathname.startsWith('/api/')) {
      if (req.method !== 'GET') return send(res, 405, { error: 'method' });
      const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const body = PUBLIC_FILES.has(name) && RT.getAsset('public/' + name);
      if (!body) return send(res, 404, { error: 'not found' });
      return send(res, 200, body, MIME[path.extname(name)] || 'application/octet-stream');
    }
    if (TOKEN && (req.headers['x-token'] || url.searchParams.get('token')) !== TOKEN) return send(res, 401, { error: 'unauthorized' });
    if (req.method === 'GET' && url.pathname === '/api/screenshot') return screenshot(res, url.searchParams.get('serial'));
    if (req.method === 'GET' && url.pathname === '/api/files/pull') {
      audit(actor, 'file-pull', { serial: url.searchParams.get('serial'), path: url.searchParams.get('path') });
      return streamPull(res, url.searchParams.get('serial'), url.searchParams.get('path'));
    }
    if (req.method === 'POST' && (url.pathname === '/api/apks' || url.pathname === '/api/files/push')) return await upload(req, res, url, actor);
    const name = `${req.method} ${url.pathname}`;
    const h = routes[name];
    if (!h) return send(res, 404, { error: 'not found' });
    const body = req.method === 'POST' ? JSON.parse((await readBody(req, 4 << 20)).toString() || '{}') : {};
    let result;
    try { result = await h(body, { url, actor }); }
    catch (e) { if (req.method === 'POST' && !QUIET.has(name)) audit(actor, url.pathname.slice(5), body, false, e.message); throw e; }
    if (req.method === 'POST') {
      if (QUIET.has(name)) {
        if (!mirrorAudit) { mirrorAudit = { actor, n: 0, serials: body.serials }; setTimeout(() => { audit(mirrorAudit.actor, 'mirror', { gestures: mirrorAudit.n, serials: mirrorAudit.serials }); mirrorAudit = null; }, 60000); }
        mirrorAudit.n++;
      } else audit(actor, url.pathname.slice(5), body, true);
    }
    send(res, 200, result === undefined ? { ok: true } : result);
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: e.message });
  }
}

const server = RT.config.tlsCert && RT.config.tlsKey
  ? https.createServer({ cert: fs.readFileSync(RT.config.tlsCert), key: fs.readFileSync(RT.config.tlsKey) }, handler)
  : http.createServer(handler);

// ---------- websockets: events, live video, logcat ----------
server.on('upgrade', (req, sock) => {
  const url = new URL(req.url, 'http://x');
  if (TOKEN && url.searchParams.get('token') !== TOKEN) { sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n'); return; }
  const ws = wsLib.accept(req, sock);
  if (!ws) return;
  const actor = { ip: req.socket.remoteAddress, ua: (req.headers['user-agent'] || '').slice(0, 120) };
  const serial = url.searchParams.get('serial');
  if (url.pathname === '/ws/events') {
    const onTask = (t) => ws.sendJSON({ type: 'task', task: t });
    const onLog = (e) => ws.sendJSON({ type: 'log', entry: e });
    bus.on('task', onTask); bus.on('log', onLog);
    ws.on('close', () => { bus.off('task', onTask); bus.off('log', onLog); });
  } else if (url.pathname === '/ws/live' && serial) {
    const control = url.searchParams.get('control') !== '0';
    if (control) audit(actor, 'live-control', { serial });
    live.startSession(ws, serial, { maxSize: +url.searchParams.get('maxSize') || 1024, fps: +url.searchParams.get('fps') || 30, bitrate: +url.searchParams.get('bitrate') || 4000000, control });
  } else if (url.pathname === '/ws/logcat' && serial) {
    const level = /^[VDIWEF]$/.test(url.searchParams.get('level') || '') ? url.searchParams.get('level') : 'V';
    const filter = (url.searchParams.get('filter') || '').toLowerCase();
    const p = spawn(ADB, ['-s', serial, 'logcat', '-v', 'time', '-T', '300', `*:${level}`], { windowsHide: true, env: ADB_ENV });
    let rest = '', pending = [], timer = null;
    const flush = () => { timer = null; if (pending.length) ws.sendJSON({ lines: pending }); pending = []; };
    p.stdout.on('data', (d) => {
      const lines = (rest + d.toString()).split(/\r?\n/); rest = lines.pop();
      for (const l of lines) if (l && (!filter || l.toLowerCase().includes(filter))) pending.push(l);
      if (pending.length > 2000) pending = pending.slice(-2000);
      if (!timer) timer = setTimeout(flush, 200);
      if (ws.buffered > 4 << 20) p.stdout.pause(), setTimeout(() => p.stdout.resume(), 500);
    });
    p.on('close', () => ws.close());
    ws.on('close', () => p.kill());
  } else ws.close();
});

const scheme = server instanceof https.Server ? 'https' : 'http';
const browseUrl = `${scheme}://${['0.0.0.0', '::'].includes(HOST) ? '127.0.0.1' : HOST}:${PORT}/${TOKEN ? '?token=' + encodeURIComponent(TOKEN) : ''}`;
function openBrowser() {
  if (!RT.config.openBrowser) return;
  const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', browseUrl]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [browseUrl]];
  try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch {}
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} is already in use. The panel may already be running; opening it.`);
    openBrowser();
    setTimeout(() => process.exit(0), 1500);
    return;
  }
  console.error(e); process.exit(1);
});
server.listen(PORT, HOST, () => {
  log(`ADB Farm Panel on ${scheme}://${HOST}:${PORT}  (adb: ${ADB})`);
  if (!['127.0.0.1', 'localhost', '::1'].includes(HOST) && !TOKEN) log('Panel is exposed on the network without a token. Anyone on the LAN can run shell on your phones.', 'warn');
  audit('system', 'server-start', { host: HOST, port: PORT, exe: RT.IS_EXE });
  adb(['start-server']);
  if (RT.IS_EXE) console.log('\nKeep this window open while you use the panel. Close it to stop.\n');
  openBrowser();
});
