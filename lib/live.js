// Live screen: scrcpy-server H.264 stream relayed to the browser over WebSocket,
// plus mirror input via persistent adb shells.
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const { ADB, ADB_ENV, adb, sh, log, sleep, pool } = require('./core');

// ---------- locate scrcpy-server ----------
function findScrcpy() {
  let jar = process.env.SCRCPY_SERVER, version = process.env.SCRCPY_VERSION;
  let exe = process.env.SCRCPY || '';
  try {
    if (!exe) exe = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['scrcpy'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
  } catch {}
  if (!jar && exe) {
    for (const c of [path.join(path.dirname(exe), 'scrcpy-server'), '/usr/local/share/scrcpy/scrcpy-server', '/usr/share/scrcpy/scrcpy-server']) if (fs.existsSync(c)) { jar = c; break; }
  }
  if (!version && exe) {
    try { version = (execFileSync(exe, ['--version'], { encoding: 'utf8', windowsHide: true }).match(/scrcpy (\d+\.\d+(?:\.\d+)?)/) || [])[1]; } catch {}
  }
  return jar && version && fs.existsSync(jar) ? { jar, version, exe } : null;
}
const SCRCPY = findScrcpy() || require('./runtime').bundledScrcpy();
if (SCRCPY) log(`scrcpy ${SCRCPY.version} ${SCRCPY.exe ? 'found' : 'bundled'}, live video enabled`);
else log('scrcpy-server not found. Live view falls back to screenshots. Set SCRCPY_SERVER and SCRCPY_VERSION.', 'warn');

// scrcpy deletes its jar when a session ends, so push it for every session (90 KB).
// Each session gets its own file so parallel sessions on one phone don't delete each other's.
async function ensureJar(serial, scid) {
  const remote = `/data/local/tmp/scrcpy-server-${scid}.jar`;
  const r = await adb(['-s', serial, 'push', SCRCPY.jar, remote], { timeout: 30000 });
  if (!r.ok) throw new Error('push scrcpy-server failed: ' + r.err);
  return remote;
}

function connectRetry(port, needByte) {
  return new Promise((resolve, reject) => {
    let tries = 0;
    const attempt = () => {
      const s = net.connect(port, '127.0.0.1');
      let done = false;
      const retry = () => { if (done) return; done = true; s.destroy(); if (++tries > 50) reject(new Error('scrcpy server did not start')); else setTimeout(attempt, 100); };
      s.once('error', retry);
      if (!needByte) { s.once('connect', () => { done = true; s.removeAllListeners('error'); resolve(s); }); return; }
      s.once('data', (d) => { done = true; s.pause(); s.removeAllListeners('error'); s.removeListener('close', retry); if (d.length > 1) s.unshift(d.subarray(1)); resolve(s); });
      s.once('close', retry);
    };
    attempt();
  });
}

/**
 * Relay one scrcpy session to a WebSocket.
 * Browser gets binary: device meta (64 B name) + codec meta (12 B) + packets (12 B header + data), exactly as scrcpy sends.
 * Browser sends binary scrcpy control messages, which go straight to the control socket.
 */
async function startSession(ws, serial, { maxSize = 1024, fps = 30, bitrate = 4000000, control = true } = {}) {
  if (!SCRCPY) { ws.sendJSON({ error: 'scrcpy not available' }); ws.close(); return; }
  const scid = (crypto.randomBytes(4).readUInt32BE() & 0x7fffffff).toString(16).padStart(8, '0');
  let proc, video, ctrl, port, closed = false;
  const cleanup = async () => {
    if (closed) return; closed = true;
    try { video && video.destroy(); } catch {}
    try { ctrl && ctrl.destroy(); } catch {}
    try { proc && proc.kill(); } catch {}
    if (port) adb(['-s', serial, 'forward', '--remove', `tcp:${port}`]);
    ws.close();
  };
  ws.on('close', cleanup);
  try {
    const jar = await ensureJar(serial, scid);
    const f = await adb(['-s', serial, 'forward', 'tcp:0', `localabstract:scrcpy_${scid}`]);
    port = parseInt(f.out, 10);
    if (!f.ok || !port) throw new Error('adb forward failed: ' + f.err);
    const args = [
      SCRCPY.version, `scid=${scid}`, 'log_level=warn', 'tunnel_forward=true', 'audio=false', `control=${control}`,
      'video_codec=h264', `max_size=${maxSize | 0}`, `max_fps=${fps | 0}`, `video_bit_rate=${bitrate | 0}`,
      'send_device_meta=true', 'send_frame_meta=true', 'send_dummy_byte=true', 'send_codec_meta=true',
    ];
    proc = spawn(ADB, ['-s', serial, 'shell', `CLASSPATH=${jar} app_process / com.genymobile.scrcpy.Server ${args.join(' ')}`], { windowsHide: true, env: ADB_ENV });
    let errOut = '';
    proc.stdout.on('data', (d) => { errOut += d; });
    proc.stderr.on('data', (d) => { errOut += d; });
    proc.on('close', (code) => {
      if (closed) return;
      log(`Live view ${serial} ended (exit ${code}): ${errOut.trim().slice(-600) || 'no output'}`, 'warn');
      ws.sendJSON({ error: errOut.trim().slice(-400) || `scrcpy server exited (${code})` });
      cleanup();
    });
    if (closed) return;
    video = await connectRetry(port, true);
    if (control) ctrl = await connectRetry(port, false);
    if (closed) return cleanup();
    ws.sendJSON({ ready: true, control });
    video.on('data', (d) => { if (!ws.send(d)) video.pause(); });
    ws.on('drain', () => video.resume());
    video.on('close', cleanup);
    video.on('error', () => {});
    video.resume();
    if (ctrl) { ctrl.on('data', () => {}); ctrl.on('close', cleanup); ctrl.on('error', () => {}); }
    ws.on('message', (m, binary) => { if (binary && ctrl) ctrl.write(m); });
  } catch (e) {
    ws.sendJSON({ error: e.message });
    cleanup();
  }
}

// ---------- mirror input via persistent shells ----------
const shells = new Map(); // serial -> {proc, t}
function shellFor(serial) {
  let s = shells.get(serial);
  if (s && s.proc.exitCode === null) { s.t = Date.now(); return s.proc; }
  const proc = spawn(ADB, ['-s', serial, 'shell'], { windowsHide: true, env: ADB_ENV, stdio: ['pipe', 'ignore', 'ignore'] });
  proc.on('error', () => {});
  shells.set(serial, { proc, t: Date.now() });
  return proc;
}
setInterval(() => { for (const [k, s] of shells) if (Date.now() - s.t > 120000) { s.proc.kill(); shells.delete(k); } }, 30000);

const geo = new Map(); // serial -> {w, h, rot, t}
async function geometry(serial) {
  const g = geo.get(serial);
  if (g && Date.now() - g.t < 8000) return g;
  const r = await sh(serial, 'wm size; dumpsys input | grep -m1 SurfaceOrientation', { timeout: 6000 });
  const sz = r.out.match(/Override size: (\d+)x(\d+)/) || r.out.match(/Physical size: (\d+)x(\d+)/);
  if (!sz) return null;
  const rot = +((r.out.match(/SurfaceOrientation: (\d)/) || [])[1] || 0);
  let w = +sz[1], h = +sz[2];
  if (rot % 2) [w, h] = [h, w];
  const v = { w, h, rot, t: Date.now() };
  geo.set(serial, v);
  return v;
}

/** gesture: {type:'tap'|'swipe', x1,y1,x2,y2 normalized 0..1, ms} | {type:'key', keycode} | {type:'text', text} */
async function mirror(serials, g) {
  await pool(serials, async (s) => {
    let cmd;
    if (g.type === 'key') cmd = `input keyevent ${g.keycode | 0}`;
    else if (g.type === 'text') cmd = `input text ${"'" + String(g.text).replace(/'/g, `'\\''`).replace(/ /g, '%s') + "'"}`;
    else {
      const d = await geometry(s);
      if (!d) return;
      const px = (v, m) => Math.round(Math.min(1, Math.max(0, +v)) * (m - 1));
      cmd = g.type === 'tap'
        ? `input tap ${px(g.x1, d.w)} ${px(g.y1, d.h)}`
        : `input swipe ${px(g.x1, d.w)} ${px(g.y1, d.h)} ${px(g.x2, d.w)} ${px(g.y2, d.h)} ${Math.max(50, Math.min(5000, g.ms | 0))}`;
    }
    shellFor(s).stdin.write(cmd + '\n');
  }, 32);
}

module.exports = { SCRCPY, startSession, mirror };
