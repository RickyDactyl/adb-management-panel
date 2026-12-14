// Background loops: polling, metrics, alerts, watchdog, charge limit, scheduler
const fs = require('fs');
const path = require('path');
const C = require('./core');
const D = require('./devices');
const { alert } = require('./alerts');
const { data, save, log, audit, sh, adb, q, pool, createTask, DIRS } = C;

const nameOf = (key) => (data.devices[key] && data.devices[key].name) || key;

// ---------- crash logs ----------
async function saveCrashLog(serial, key, pkg, reason) {
  const r = await sh(serial, 'logcat -b crash -d -t 300; echo "----- errors -----"; logcat -d -t 400 "*:E"', { timeout: 20000 });
  const safe = (s) => String(s).replace(/[^\w.-]/g, '_');
  const file = `${new Date().toISOString().replace(/[:.]/g, '-')}_${safe(key)}_${safe(pkg || 'manual')}.txt`;
  const head = `Device: ${nameOf(key)} (${key}) via ${serial}\nPackage: ${pkg || '-'}\nReason: ${reason}\nTime: ${new Date().toString()}\n\n`;
  fs.writeFileSync(path.join(DIRS.crash, file), head + (r.out || r.err));
  return file;
}

// ---------- device state loop ----------
let polling = false;
setInterval(async () => {
  if (polling) return; polling = true;
  try { await D.poll(); } catch (e) { log('poll error: ' + e.message, 'error'); }
  polling = false;
}, 4000);

D.hooks.onDropAlert.push((key) => alert('drop', key, `Device dropped off for over ${data.settings.alerts.dropAfterSec}s.`));
D.hooks.onUp.push((key, wasAlerted) => { if (wasAlerted) alert('recovered', key, 'Device is back online.'); });
D.hooks.onNewUsb.push(async (fresh) => {
  if (!data.settings.autoQuickConnect) return;
  log(`Auto quick connect: ${fresh.join(', ')}`);
  const res = await D.quickConnect(fresh);
  audit('auto', 'quick-connect', { serials: fresh, results: res.map((r) => ({ serial: r.serial, ok: r.ok, msg: r.msg })) });
});

setInterval(() => { if (data.settings.autoReconnect) D.reconnectSaved().catch(() => {}); }, 30000);

// ---------- metrics + health checks + charge limit ----------
const chargeState = new Map(); // key -> 'stopped'|'started'
const lowStorage = new Set();
async function metricsTick() {
  const m = D.onlineByKey();
  const a = data.settings.alerts, ch = data.settings.charge;
  await pool([...m], async ([key, serial]) => {
    const x = await D.sampleMetrics(serial, key);
    if (!x) return;
    if (x.temp !== undefined && x.temp >= a.tempMax) alert('overheat', key, `Battery temperature ${x.temp}°C (limit ${a.tempMax}°C).`);
    if (x.batt !== undefined && x.batt <= a.battLow && !x.charging) alert('battery', key, `Battery at ${x.batt}% and not charging.`);
    if (x.storage !== undefined && 100 - x.storage <= a.storageLowPct) { lowStorage.add(key); alert('storage', key, `Storage ${x.storage}% used, ${x.freeGb} GB free.`); } else lowStorage.delete(key);
    if (ch.enabled && x.batt !== undefined) {
      const wrap = (c) => (ch.useSu ? `su -c ${q(c)}` : c);
      const cur = chargeState.get(key);
      if (x.batt >= ch.stopAt && cur !== 'stopped') {
        const r = await sh(serial, wrap(ch.stopCmd));
        chargeState.set(key, 'stopped');
        log(`Charge limit: stop charging ${nameOf(key)} at ${x.batt}% ${r.ok ? '' : '(failed: ' + (r.err || r.out).trim() + ')'}`);
        audit('charge-limit', 'stop-charging', { key, batt: x.batt }, r.ok);
      } else if (x.batt <= ch.startAt && cur !== 'started') {
        const r = await sh(serial, wrap(ch.startCmd));
        chargeState.set(key, 'started');
        log(`Charge limit: start charging ${nameOf(key)} at ${x.batt}%`);
        audit('charge-limit', 'start-charging', { key, batt: x.batt }, r.ok);
      }
    }
  }, 12);
}
let metricsTimer;
function scheduleMetrics() {
  clearTimeout(metricsTimer);
  metricsTimer = setTimeout(async () => { try { await metricsTick(); } catch (e) { log('metrics error: ' + e.message, 'error'); } scheduleMetrics(); }, Math.max(15, data.settings.metricsIntervalSec) * 1000);
}
setTimeout(() => metricsTick().finally(scheduleMetrics), 6000);

// ---------- watchdog ----------
const lastRestart = new Map();
async function watchdogTick() {
  const rules = data.watch.filter((w) => w.enabled && w.pkg);
  if (!rules.length) return;
  const m = D.onlineByKey();
  await pool([...m], async ([key, serial]) => {
    const tags = (data.devices[key] && data.devices[key].tags) || [];
    const mine = rules.filter((w) => !w.tags || !w.tags.length || w.tags.some((t) => tags.includes(t)));
    if (!mine.length) return;
    const script = mine.map((w) => `pidof ${q(w.pkg)} >/dev/null || echo "DEAD ${w.pkg}"`).join('; ') + '; dumpsys window | grep -m1 -E "mCurrentFocus|Not Responding"';
    const r = await sh(serial, script, { timeout: 10000 });
    if (!r.ok && !r.out) return;
    for (const w of mine) {
      const dead = r.out.includes(`DEAD ${w.pkg}`);
      const anr = w.restartOnAnr !== false && new RegExp(`Not Responding: ${w.pkg.replace(/\./g, '\\.')}`).test(r.out);
      if (!dead && !anr) continue;
      const id = `${key}:${w.pkg}`;
      if (Date.now() - (lastRestart.get(id) || 0) < 60000) continue;
      lastRestart.set(id, Date.now());
      const reason = anr ? 'not responding' : 'not running';
      const file = await saveCrashLog(serial, key, w.pkg, reason);
      if (anr) await sh(serial, `am force-stop ${q(w.pkg)}`);
      const l = await sh(serial, `monkey -p ${q(w.pkg)} -c android.intent.category.LAUNCHER 1`, { timeout: 15000 });
      log(`Watchdog: ${w.pkg} ${reason} on ${nameOf(key)}, restarted ${l.ok ? 'ok' : 'FAILED'}. Log: ${file}`, 'warn');
      audit('watchdog', 'restart-app', { key, serial, pkg: w.pkg, reason, crashLog: file }, l.ok);
      alert('crash', key, `${w.pkg} was ${reason}. Restarted ${l.ok ? 'OK' : 'FAILED'}. Crash log saved: ${file}`);
    }
  }, 12);
}
let wdBusy = false;
setInterval(async () => { if (wdBusy) return; wdBusy = true; try { await watchdogTick(); } catch (e) { log('watchdog error: ' + e.message, 'error'); } wdBusy = false; }, 30000);

// ---------- scheduler ----------
function nextRun(job, from = Date.now()) {
  const s = job.schedule || {};
  if (s.type === 'interval') { const ms = Math.max(1, +s.minutes || 60) * 60000; return job.lastRun ? Math.max(from, job.lastRun + ms) : from + ms; }
  if (s.type === 'daily') {
    const [hh, mm] = String(s.time || '03:00').split(':').map(Number);
    const days = s.days && s.days.length ? s.days : [0, 1, 2, 3, 4, 5, 6];
    const d = new Date(from);
    for (let i = 0; i < 8; i++) {
      const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, hh, mm, 0, 0);
      if (c.getTime() > from && days.includes(c.getDay())) return c.getTime();
    }
  }
  return null;
}

// action runners shared by jobs and API
const actions = {};
actions.shell = (serials, { cmd }, title, actor) => createTask(title || `Shell: ${cmd}`, serials, async (s, out) => (await C.adbStream(['-s', s, 'shell', cmd], out, { timeout: 120000 })).ok, { actor });
actions.preset = (serials, { presetId }, title, actor) => {
  const p = data.presets.find((x) => x.id === presetId);
  if (!p) throw new Error('preset not found');
  return actions.shell(serials, { cmd: p.cmd }, title || `Preset: ${p.name}`, actor);
};
actions.reboot = (serials, { mode }, title, actor) => {
  const extra = ['recovery', 'bootloader'].includes(mode) ? [mode] : [];
  return createTask(title || 'Reboot', serials, async (s, out) => { const r = await adb(['-s', s, 'reboot', ...extra]); out(r.out + r.err); return r.ok; }, { actor });
};
actions.cleanup = (serials, _, title, actor) => createTask(title || 'Clear caches', serials, async (s, out) => {
  const before = await sh(s, 'df /data | tail -1');
  const r = await sh(s, 'pm trim-caches 999G', { timeout: 120000 });
  const after = await sh(s, 'df /data | tail -1');
  const free = (x) => +((x.out.match(/^\S+\s+\d+\s+\d+\s+(\d+)/m) || [])[1] || 0);
  out(`${r.out}${r.err}Freed ${((free(after) - free(before)) / 1024).toFixed(0)} MB`);
  return r.ok;
}, { actor });
actions.install = (serials, { apkId, downgrade }, title, actor, stages, stopOnFailPct) => {
  const apk = data.apks.find((a) => a.id === apkId);
  if (!apk) throw new Error('APK not in library');
  const file = path.join(DIRS.apks, apk.file);
  return createTask(title || `Install ${apk.label || apk.pkg} ${apk.versionName || ''}`, serials, async (s, out) => {
    const r = await C.adbStream(['-s', s, 'install', '-r', '-g', ...(downgrade ? ['-d'] : []), file], out, { timeout: 600000 });
    return r.ok;
  }, { actor, stages, stopOnFailPct, concurrency: 8 });
};
actions.setup = (serials, _, title, actor) => {
  const st = data.settings.setup;
  const cmds = [];
  if (st.screenTimeoutSec) cmds.push(`settings put system screen_off_timeout ${(+st.screenTimeoutSec * 1000) | 0}`);
  if (st.stayAwake) cmds.push('settings put global stay_on_while_plugged_in 7');
  if (st.brightnessMin) cmds.push('settings put system screen_brightness_mode 0', 'settings put system screen_brightness 1');
  if (st.animationsOff) cmds.push('settings put global window_animation_scale 0', 'settings put global transition_animation_scale 0', 'settings put global animator_duration_scale 0');
  for (const l of String(st.extraCmds || '').split(/\r?\n/)) if (l.trim()) cmds.push(l.trim());
  const apks = (st.apkIds || []).map((id) => data.apks.find((a) => a.id === id)).filter(Boolean);
  return createTask(title || 'New phone setup', serials, async (s, out) => {
    let ok = true;
    for (const c of cmds) { out(`$ ${c}\n`); const r = await sh(s, c); if (r.out || r.err) out(r.out + r.err); if (!r.ok) ok = false; }
    for (const a of apks) {
      out(`$ install ${a.label || a.pkg}\n`);
      const r = await C.adbStream(['-s', s, 'install', '-r', '-g', path.join(DIRS.apks, a.file)], out, { timeout: 600000 });
      if (!r.ok) ok = false;
    }
    return ok;
  }, { actor, concurrency: 8 });
};

function runJob(job, actor = 'scheduler') {
  const serials = D.resolveTarget(job.target);
  job.lastRun = Date.now();
  job.nextRun = nextRun(job, job.lastRun + 1000);
  save();
  if (!serials.length) { log(`Job "${job.name}": no online target devices`, 'warn'); job.lastResult = 'no devices'; return null; }
  const fn = actions[job.action.type];
  if (!fn) throw new Error('unknown action ' + job.action.type);
  log(`Job "${job.name}" running on ${serials.length} device(s)`);
  audit(actor, 'job-run', { job: job.name, id: job.id, action: job.action, devices: serials.length });
  const t = fn(serials, job.action, `Job: ${job.name}`, actor);
  job.lastResult = `task #${t.id}`;
  return t;
}

setInterval(() => {
  const now = Date.now();
  for (const j of data.jobs) {
    if (!j.enabled) continue;
    if (!j.nextRun) { j.nextRun = nextRun(j, now); save(); continue; }
    if (j.nextRun <= now) { try { runJob(j); } catch (e) { log(`Job "${j.name}" failed: ${e.message}`, 'error'); j.nextRun = nextRun(j, now + 1000); save(); } }
  }
}, 15000);

module.exports = { actions, runJob, nextRun, saveCrashLog, lowStorage };
