// Secondary pages: apps, files, APK library, automation, logcat, audit, settings, pairing
const deviceOptions = () => S.devices.filter(online).map((d) => [d.serial, `${d.name || d.model} · ${d.serial}`]);
function syncDeviceSelects() { for (const id of ['#appsDevice', '#filesDevice', '#lcDevice']) fillSelect($(id), deviceOptions()); }
window.addEventListener('state', syncDeviceSelects);
const splitTags = (s) => String(s || '').split(',').map((x) => x.trim()).filter(Boolean);

// ---------- apps ----------
let appsCache = [];
async function loadApps() {
  const serial = $('#appsDevice').value; if (!serial) return toast('No online device.');
  $('#appsRows').innerHTML = '<tr><td colspan="3" class="dim">Loading…</td></tr>';
  try { appsCache = await api(`/api/apps?serial=${encodeURIComponent(serial)}&all=${$('#appsAll').checked ? 1 : 0}`); renderApps(); }
  catch (e) { $('#appsRows').innerHTML = `<tr><td colspan="3" class="bad">${esc(e.message)}</td></tr>`; }
}
function renderApps() {
  const f = $('#appsFilter').value.toLowerCase();
  const list = appsCache.filter((a) => !f || a.pkg.toLowerCase().includes(f));
  $('#appsRows').innerHTML = list.map((a) => `<tr><td class="mono">${esc(a.pkg)}</td><td>${a.running ? '<span class="pill s-ok">running</span>' : ''} ${a.disabled ? '<span class="pill s-skipped">disabled</span>' : ''}</td><td>
    ${['launch', 'stop', 'clear', 'grantAll', 'grant', 'revoke', a.disabled ? 'enable' : 'disable', 'uninstall'].map((x) => `<button class="sm ${['uninstall', 'clear'].includes(x) ? 'danger' : ''}" onclick="appAction(${jsq(a.pkg)}, '${x}')">${{ grantAll: 'grant all', grant: 'grant…', revoke: 'revoke…', clear: 'clear data' }[x] || x}</button>`).join(' ')}</td></tr>`).join('') || '<tr><td colspan="3" class="dim">No packages.</td></tr>';
}
function appTargets() { const s = selSerials(); return s.length ? s : [$('#appsDevice').value].filter(Boolean); }
function appAction(pkg, action) {
  const serials = appTargets();
  const go = (perm) => startTask('/api/apps/action', { pkg, action, perm, serials }).then(() => setTimeout(loadApps, 1500));
  if (action === 'grant' || action === 'revoke') return promptModal(`${action} permission · ${pkg}`, [{ id: 'perm', label: 'Permission', value: 'android.permission.' }], (v) => go(v.perm));
  if (['uninstall', 'clear'].includes(action) && !confirm(`${action === 'clear' ? 'Clear all data of' : 'Uninstall'} ${pkg} on ${serials.length} device(s)?`)) return;
  go();
}
$('#appsLoad').onclick = loadApps;
$('#appsFilter').oninput = renderApps;
function gotoApps(serial) { closeModal(); showPage('apps'); syncDeviceSelects(); $('#appsDevice').value = serial; loadApps(); }

// ---------- files ----------
async function loadFiles(p) {
  const serial = $('#filesDevice').value; if (!serial) return;
  if (p) $('#filesPath').value = p;
  const dir = $('#filesPath').value || '/';
  $('#filesRows').innerHTML = '<tr><td colspan="5" class="dim">Loading…</td></tr>';
  try {
    const r = await api(`/api/files?serial=${encodeURIComponent(serial)}&path=${encodeURIComponent(dir)}`);
    $('#filesRows').innerHTML = (r.error ? `<tr><td colspan="5" class="warnc">${esc(r.error)}</td></tr>` : '') + (r.items.map((f) => `<tr>
      <td class="${f.type === 'dir' ? 'dir' : ''}" ${f.type === 'dir' ? `onclick="loadFiles(${jsq(f.path)})"` : ''}>${f.type === 'dir' ? '📁' : f.type === 'link' ? '🔗' : '📄'} ${esc(f.name)}${f.link ? ` <span class="dim">→ ${esc(f.link)}</span>` : ''}</td>
      <td>${f.type === 'file' ? fmtSize(f.size) : ''}</td><td class="dim">${esc(f.mtime)}</td><td class="mono dim">${esc(f.perms)}</td>
      <td>${f.type === 'link' ? `<button class="sm" onclick="loadFiles(${jsq(f.path)})">open</button>` : ''}${f.type === 'file' ? `<button class="sm" onclick="pullFile(${jsq(f.path)})">download</button>` : ''} <button class="sm danger" onclick="delFile(${jsq(f.path)})">delete</button></td></tr>`).join('') || '<tr><td colspan="5" class="dim">Empty folder.</td></tr>');
  } catch (e) { $('#filesRows').innerHTML = `<tr><td colspan="5" class="bad">${esc(e.message)}</td></tr>`; }
}
function pullFile(p) {
  const a = document.createElement('a');
  a.href = `/api/files/pull?serial=${encodeURIComponent($('#filesDevice').value)}&path=${encodeURIComponent(p)}&token=${encodeURIComponent(token)}`;
  a.download = p.split('/').pop(); a.click();
}
async function delFile(p) {
  if (!confirm(`Delete ${p}? Folders are deleted with everything inside. This cannot be undone.`)) return;
  try { await api('/api/files/delete', { serial: $('#filesDevice').value, path: p }); loadFiles(); } catch (e) { toast(e.message); }
}
$('#filesGo').onclick = () => loadFiles();
$('#filesPath').onkeydown = (e) => { if (e.key === 'Enter') loadFiles(); };
$('#filesUp').onclick = () => { const p = $('#filesPath').value.replace(/\/+$/, ''); loadFiles(p.slice(0, p.lastIndexOf('/')) || '/'); };
$('#filesDevice').onchange = () => loadFiles();
$('#filesMkdir').onclick = () => promptModal('New folder', [{ id: 'name', label: 'Name' }], async (v) => {
  if (!v.name) return;
  try { await api('/api/files/mkdir', { serial: $('#filesDevice').value, path: $('#filesPath').value.replace(/\/+$/, '') + '/' + v.name }); closeModal(); loadFiles(); } catch (e) { toast(e.message); }
});
$('#filesPush').onclick = () => pickFile('', async (f) => {
  const serials = $('#filesPushSel').checked ? selSerials() : [$('#filesDevice').value];
  if (!serials.length || !serials[0]) return toast('No target devices.');
  await startTask(`/api/files/push?serials=${encodeURIComponent(serials.join(','))}&dir=${encodeURIComponent($('#filesPath').value)}&name=${encodeURIComponent(f.name)}`, f, true);
  setTimeout(loadFiles, 2000);
});
function gotoFiles(serial) { closeModal(); showPage('files'); syncDeviceSelects(); $('#filesDevice').value = serial; loadFiles('/sdcard'); }
window.addEventListener('page', (e) => { if (e.detail === 'files' && !$('#filesRows').children.length) { syncDeviceSelects(); loadFiles(); } });

// ---------- APK library + rollout ----------
function renderApks() {
  $('#apkRows').innerHTML = S.apks.map((a) => `<tr><td>${esc(a.label)}</td><td class="mono">${esc(a.pkg || '?')}</td><td>${esc(a.versionName || '?')} <span class="dim">(${esc(a.versionCode ?? '?')})</span></td><td>${fmtSize(a.size)}</td><td class="dim">${fmtTime(a.added)}</td>
    <td><button class="sm" onclick="installApk('${a.id}')">Install on selected</button> <button class="sm danger" onclick="delApk('${a.id}')">delete</button></td></tr>`).join('') || '<tr><td colspan="6" class="dim">No APKs yet.</td></tr>';
  fillSelect($('#roApk'), S.apks.map((a) => [a.id, `${a.label} ${a.versionName || ''}`]));
}
function installApk(id) { const s = needSel(); if (s) startTask('/api/action', { type: 'install', apkId: id, serials: s }); }
async function delApk(id) { if (!confirm('Delete this APK from the library?')) return; await api('/api/apks/delete', { id }); refresh(); }
$('#apkUpload').onclick = () => pickFile('.apk', async (f) => {
  toast(`Uploading ${f.name}…`);
  try { const a = await api(`/api/apks?name=${encodeURIComponent(f.name)}`, f, true); toast(`Added ${a.label} ${a.versionName || ''}`); refresh(); } catch (e) { toast('Upload failed: ' + e.message); }
});
$('#roStart').onclick = () => {
  const tags = splitTags($('#roStages').value);
  const stages = tags.length ? tags.map((t) => ({ type: 'tags', tags: [t] })) : [{ type: 'all' }];
  if (!$('#roApk').value) return toast('Upload an APK first.');
  if (!confirm(`Roll out in ${stages.length} stage(s)${tags.length ? ': ' + tags.join(' → ') : ' to all online devices'}?`)) return;
  startTask('/api/rollout', { apkId: $('#roApk').value, stages, stopOnFailPct: +$('#roFail').value, downgrade: $('#roDown').checked });
};
$('#roVersions').onclick = async () => {
  const a = S.apks.find((x) => x.id === $('#roApk').value); if (!a) return;
  $('#roVersionsOut').innerHTML = '<div class="dim">Checking devices…</div>';
  try {
    const r = await api('/api/apks/versions?id=' + a.id);
    const groups = {};
    r.forEach((x) => (groups[x.versionName || 'not installed'] = groups[x.versionName || 'not installed'] || []).push(x));
    $('#roVersionsOut').innerHTML = `<h3>${esc(a.pkg)} across ${r.length} online device(s)</h3>` + Object.entries(groups).map(([v, l]) => `<div style="margin-bottom:6px"><b class="${v === a.versionName ? 'okc' : v === 'not installed' ? 'dim' : 'warnc'}">${esc(v)}</b> · ${l.length} <button class="sm" onclick='selectSerials(${esc(JSON.stringify(l.map((x) => x.serial)))})'>select these</button><div class="dim mono" style="font-size:11px">${l.map((x) => esc(label(x.serial))).join(', ')}</div></div>`).join('');
  } catch (e) { $('#roVersionsOut').innerHTML = `<div class="bad">${esc(e.message)}</div>`; }
};
function selectSerials(l) { selected.clear(); l.forEach((s) => selected.add(s)); render(); toast(`${l.length} device(s) selected on the Devices tab.`); }

// ---------- automation: presets, watchdog, jobs ----------
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
$('#jDays').innerHTML = DAYS.map((d, i) => `<label class="tog"><input type="checkbox" class="jday" value="${i}" checked>${d}</label>`).join(' ');
function renderAutomation() {
  $('#presetList').innerHTML = S.presets.map((p) => `<div class="bar" style="margin-bottom:4px"><b style="min-width:110px">${esc(p.name)}</b><code class="mono dim grow">${esc(p.cmd)}</code><button class="sm" onclick="runPreset('${p.id}')">Run on selected</button><button class="sm danger" onclick="delPreset('${p.id}')">✕</button></div>`).join('') || '<div class="dim">No presets.</div>';
  $('#watchList').innerHTML = S.watch.map((w) => `<div class="bar" style="margin-bottom:4px"><input type="checkbox" ${w.enabled ? 'checked' : ''} onchange="toggleWatch('${w.id}', this.checked)"><code class="mono grow">${esc(w.pkg)}</code><span class="dim">${w.tags.length ? 'tags: ' + esc(w.tags.join(', ')) : 'all devices'}</span><button class="sm danger" onclick="delWatch('${w.id}')">✕</button></div>`).join('') || '<div class="dim">No apps watched.</div>';
  fillSelect($('#jPreset'), S.presets.map((p) => [p.id, p.name]));
  fillSelect($('#jApk'), S.apks.map((a) => [a.id, `${a.label} ${a.versionName || ''}`]));
  const actName = (a) => ({ shell: `Shell: ${a.cmd}`, preset: `Preset: ${(S.presets.find((p) => p.id === a.presetId) || {}).name || '?'}`, reboot: 'Reboot', cleanup: 'Clear caches', install: `Install ${(S.apks.find((x) => x.id === a.apkId) || {}).label || '?'}`, setup: 'New phone setup' }[a.type]);
  const sched = (s) => (s.type === 'interval' ? `every ${s.minutes} min` : `daily ${s.time}${s.days && s.days.length < 7 ? ' ' + s.days.map((d) => DAYS[d]).join(',') : ''}`);
  $('#jobRows').innerHTML = S.jobs.map((j) => `<tr><td><input type="checkbox" ${j.enabled ? 'checked' : ''} onchange='toggleJob(${esc(JSON.stringify(j.id))}, this.checked)'></td><td>${esc(j.name)}</td><td class="mono">${esc(actName(j.action))}</td>
    <td>${j.target.type === 'tags' ? 'tags: ' + esc(j.target.tags.join(', ')) : 'all online'}</td><td>${esc(sched(j.schedule))}</td><td>${j.enabled ? fmtTime(j.nextRun) : '<span class="dim">off</span>'}</td><td class="dim">${fmtTime(j.lastRun)} ${esc(j.lastResult || '')}</td>
    <td><button class="sm" onclick="runJob('${j.id}')">Run now</button> <button class="sm danger" onclick="delJob('${j.id}')">✕</button></td></tr>`).join('') || '<tr><td colspan="8" class="dim">No jobs.</td></tr>';
}
function runPreset(id) { const s = needSel(); if (s) startTask('/api/action', { type: 'preset', presetId: id, serials: s }); }
async function delPreset(id) { await api('/api/presets/delete', { id }); refresh(); }
$('#prAdd').onclick = async () => { try { await api('/api/presets/save', { name: $('#prName').value, cmd: $('#prCmd').value }); $('#prName').value = $('#prCmd').value = ''; refresh(); } catch (e) { toast(e.message); } };
async function toggleWatch(id, enabled) { const w = S.watch.find((x) => x.id === id); await api('/api/watch/save', { ...w, enabled }); refresh(); }
async function delWatch(id) { await api('/api/watch/delete', { id }); refresh(); }
$('#wAdd').onclick = async () => { try { await api('/api/watch/save', { pkg: $('#wPkg').value.trim(), tags: splitTags($('#wTags').value), enabled: true }); $('#wPkg').value = $('#wTags').value = ''; refresh(); } catch (e) { toast(e.message); } };
async function toggleJob(id, enabled) { const j = S.jobs.find((x) => x.id === id); await api('/api/jobs/save', { ...j, enabled }); refresh(); }
async function delJob(id) { if (confirm('Delete this job?')) { await api('/api/jobs/delete', { id }); refresh(); } }
function runJob(id) { startTask('/api/jobs/run', { id }); }
$('#jAction').onchange = () => { const v = $('#jAction').value; $('#jCmd').style.display = v === 'shell' ? '' : 'none'; $('#jPreset').style.display = v === 'preset' ? '' : 'none'; $('#jApk').style.display = v === 'install' ? '' : 'none'; };
$('#jTarget').onchange = () => { $('#jTags').style.display = $('#jTarget').value === 'tags' ? '' : 'none'; };
$('#jSched').onchange = () => { const d = $('#jSched').value === 'daily'; $('#jTime').style.display = d ? '' : 'none'; $('#jDays').style.display = d ? '' : 'none'; $('#jMin').style.display = d ? 'none' : ''; };
$('#jAdd').onclick = async () => {
  const type = $('#jAction').value;
  const job = {
    name: $('#jName').value.trim(), enabled: true,
    action: { type, cmd: $('#jCmd').value, presetId: $('#jPreset').value, apkId: $('#jApk').value },
    target: $('#jTarget').value === 'tags' ? { type: 'tags', tags: splitTags($('#jTags').value) } : { type: 'all' },
    schedule: $('#jSched').value === 'daily' ? { type: 'daily', time: $('#jTime').value, days: $$('.jday').filter((c) => c.checked).map((c) => +c.value) } : { type: 'interval', minutes: +$('#jMin').value },
  };
  if (type === 'shell' && !job.action.cmd) return toast('Enter a command.');
  try { await api('/api/jobs/save', job); $('#jName').value = ''; toast('Job saved'); refresh(); } catch (e) { toast(e.message); }
};

// ---------- logcat + crash logs ----------
let lcWs = null;
function stopLogcat() { if (lcWs) { lcWs.onclose = null; lcWs.close(); lcWs = null; } }
$('#lcStart').onclick = () => {
  stopLogcat();
  const out = $('#logcatOut'); out.textContent = '';
  const serial = $('#lcDevice').value; if (!serial) return toast('No online device.');
  lcWs = new WebSocket(wsUrl(`/ws/logcat?serial=${encodeURIComponent(serial)}&level=${$('#lcLevel').value}&filter=${encodeURIComponent($('#lcFilter').value)}`));
  lcWs.onmessage = (m) => {
    const { lines } = JSON.parse(m.data);
    const html = lines.map((l) => { const lv = (l.match(/^\S+ \S+ ([VDIWEF])\//) || [])[1] || 'I'; return `<div class="lc-${lv}">${esc(l)}</div>`; }).join('');
    out.insertAdjacentHTML('beforeend', html);
    while (out.children.length > 5000) out.firstChild.remove();
    if ($('#lcFollow').checked) out.scrollTop = out.scrollHeight;
  };
  lcWs.onclose = () => { out.insertAdjacentHTML('beforeend', '<div class="dim">— stream ended —</div>'); };
};
$('#lcStop').onclick = stopLogcat;
$('#lcClear').onclick = async () => { await api('/api/logcat/clear', { serials: [$('#lcDevice').value] }); $('#logcatOut').textContent = ''; toast('Logcat cleared on device'); };
$('#lcSave').onclick = async () => { try { const r = await api('/api/crashlogs/save', { serial: $('#lcDevice').value }); toast('Saved ' + r.file); loadCrashes(); } catch (e) { toast(e.message); } };
async function loadCrashes() {
  const l = await api('/api/crashlogs');
  $('#crashRows').innerHTML = l.map((c) => `<tr><td class="link mono" onclick="viewCrash(${jsq(c.file)})">${esc(c.file)}</td><td>${fmtSize(c.size)}</td><td><button class="sm danger" onclick="delCrash(${jsq(c.file)})">✕</button></td></tr>`).join('') || '<tr><td colspan="3" class="dim">No crash logs. The watchdog saves one each time it restarts an app.</td></tr>';
}
async function viewCrash(f) { const r = await api('/api/crashlogs/view?file=' + encodeURIComponent(f)); openModal(f, `<pre style="max-height:80vh">${esc(r.text)}</pre>`); }
async function delCrash(f) { await api('/api/crashlogs/delete', { file: f }); loadCrashes(); }
function gotoLogcat(serial) { closeModal(); showPage('logs'); syncDeviceSelects(); $('#lcDevice').value = serial; $('#lcStart').click(); }
window.addEventListener('page', (e) => { if (e.detail === 'logs') { syncDeviceSelects(); loadCrashes(); } else stopLogcat(); });

// ---------- audit ----------
let auditList = [];
async function loadAudit(more) {
  const before = more && auditList.length ? auditList[auditList.length - 1].t : '';
  const l = await api(`/api/audit?q=${encodeURIComponent($('#auditQ').value)}&limit=300&before=${before}`);
  auditList = more ? auditList.concat(l) : l;
  $('#auditInfo').textContent = `${auditList.length} entries`;
  const who = (a) => (typeof a === 'string' ? a : `${a.ip || ''}`);
  $('#auditRows').innerHTML = auditList.map((e) => `<tr><td>${fmtTime(e.t)}</td><td class="dim" title="${esc(e.actor && e.actor.ua || '')}">${esc(who(e.actor))}</td><td><b>${esc(e.action)}</b></td>
    <td><span class="pill s-${e.ok ? 'ok' : 'fail'}">${e.ok ? 'ok' : 'failed'}</span>${e.error ? ` <span class="bad">${esc(e.error)}</span>` : ''}</td>
    <td class="mono" style="white-space:normal;max-width:700px;font-size:11px">${esc(JSON.stringify(e.details || {})).slice(0, 600)}</td></tr>`).join('') || '<tr><td colspan="5" class="dim">Nothing logged yet.</td></tr>';
}
$('#auditGo').onclick = () => loadAudit();
$('#auditQ').onkeydown = (e) => { if (e.key === 'Enter') loadAudit(); };
$('#auditMore').onclick = () => loadAudit(true);
window.addEventListener('page', (e) => { if (e.detail === 'audit') loadAudit(); });

// ---------- settings ----------
const EVENTS = { drop: 'dropped', recovered: 'back online', overheat: 'overheat', crash: 'app crash', storage: 'low storage', battery: 'low battery' };
function fillSettings() {
  const s = S.settings, a = s.alerts, e = a.email;
  $('#alEvents').innerHTML = Object.entries(EVENTS).map(([k, v]) => `<label class="tog" style="margin-right:10px"><input type="checkbox" class="alev" value="${k}" ${a.events[k] ? 'checked' : ''}>${v}</label>`).join('');
  $('#alDrop').value = a.dropAfterSec; $('#alTemp').value = a.tempMax; $('#alBatt').value = a.battLow; $('#alStore').value = a.storageLowPct; $('#alCool').value = a.cooldownMin;
  $('#hookList').innerHTML = a.webhooks.map((h, i) => `<div class="bar"><span class="pill s-skipped">${esc(h.type)}</span><span class="mono grow" style="overflow:hidden;text-overflow:ellipsis">${esc(h.url)}</span><button class="sm danger" onclick="delHook(${i})">✕</button></div>`).join('') || '<div class="dim">None.</div>';
  $('#emOn').checked = e.enabled; $('#emHost').value = e.host; $('#emPort').value = e.port; $('#emSecure').checked = e.secure; $('#emUser').value = e.user; $('#emPass').value = e.pass; $('#emFrom').value = e.from; $('#emTo').value = e.to;
  const su = s.setup;
  $('#suTimeout').value = su.screenTimeoutSec; $('#suAwake').checked = su.stayAwake; $('#suBright').checked = su.brightnessMin; $('#suAnim').checked = su.animationsOff; $('#suExtra').value = su.extraCmds;
  $('#suApks').innerHTML = S.apks.map((x) => `<label class="tog" style="display:flex"><input type="checkbox" class="suapk" value="${x.id}" ${su.apkIds.includes(x.id) ? 'checked' : ''}>${esc(x.label)} ${esc(x.versionName || '')}</label>`).join('') || 'Upload APKs in the APK library to include them.';
  const c = s.charge;
  $('#chOn').checked = c.enabled; $('#chStop').value = c.stopAt; $('#chStart').value = c.startAt; $('#chSu').checked = c.useSu; $('#chStopCmd').value = c.stopCmd; $('#chStartCmd').value = c.startCmd;
  $('#mInt').value = s.metricsIntervalSec;
}
const saveSettings = async (patch, msg = 'Saved') => { try { await api('/api/settings', patch); toast(msg); await refresh(); fillSettings(); } catch (e) { toast(e.message); } };
function alertPatch() {
  return { alerts: {
    events: Object.fromEntries($$('.alev').map((c) => [c.value, c.checked])),
    dropAfterSec: +$('#alDrop').value, tempMax: +$('#alTemp').value, battLow: +$('#alBatt').value, storageLowPct: +$('#alStore').value, cooldownMin: +$('#alCool').value,
    email: { enabled: $('#emOn').checked, host: $('#emHost').value.trim(), port: +$('#emPort').value, secure: $('#emSecure').checked, user: $('#emUser').value.trim(), pass: $('#emPass').value, from: $('#emFrom').value.trim(), to: $('#emTo').value.trim() },
  } };
}
$('#alSave').onclick = () => saveSettings(alertPatch());
$('#alTest').onclick = async () => { await api('/api/settings', alertPatch()); try { const r = await api('/api/alerts/test', {}); toast(r.sent ? (r.errors.length ? 'Some failed: ' + r.errors.join('; ') : `Sent to ${r.sent} channel(s)`) : 'No channels set up.', 7000); } catch (e) { toast(e.message); } };
$('#hookAdd').onclick = () => { const url = $('#hookUrl').value.trim(); if (!/^https?:\/\//.test(url)) return toast('Enter a webhook URL'); $('#hookUrl').value = ''; saveSettings({ alerts: { webhooks: [...S.settings.alerts.webhooks, { type: $('#hookType').value, url }] } }); };
function delHook(i) { const w = S.settings.alerts.webhooks.slice(); w.splice(i, 1); saveSettings({ alerts: { webhooks: w } }); }
$('#suSave').onclick = () => saveSettings({ setup: { screenTimeoutSec: +$('#suTimeout').value, stayAwake: $('#suAwake').checked, brightnessMin: $('#suBright').checked, animationsOff: $('#suAnim').checked, extraCmds: $('#suExtra').value, apkIds: $$('.suapk').filter((c) => c.checked).map((c) => c.value) } });
$('#chSave').onclick = () => saveSettings({ charge: { enabled: $('#chOn').checked, stopAt: +$('#chStop').value, startAt: +$('#chStart').value, useSu: $('#chSu').checked, stopCmd: $('#chStopCmd').value, startCmd: $('#chStartCmd').value } });
$('#mSave').onclick = () => saveSettings({ metricsIntervalSec: Math.max(15, +$('#mInt').value) });
async function checkMdns() { try { const r = await api('/api/mdns'); $('#mdnsInfo').innerHTML = r.ok ? '<span class="okc">mDNS is on. QR pairing works.</span>' : '<span class="warnc">mDNS is off on the running adb server, so QR pairing cannot find phones. Code pairing still works. Restart adb below to turn it on. Wireless phones reconnect automatically after about 30 s.</span>'; return r.ok; } catch { return false; } }
$('#adbRestart').onclick = async () => {
  if (!confirm('Restart the adb server? Every connected phone drops for a few seconds, then saved phones reconnect.')) return;
  toast('Restarting adb…'); const r = await api('/api/adb/restart', {}); toast(r.ok ? 'adb restarted' : 'Restart failed: ' + r.msg); checkMdns(); setTimeout(() => $('#reconnectBtn').click(), 3000);
};
window.addEventListener('page', (e) => { if (e.detail === 'settings') { fillSettings(); checkMdns(); } if (e.detail === 'apks') renderApks(); if (e.detail === 'automation') renderAutomation(); });
window.addEventListener('state', () => { if ($('#page-apks').classList.contains('on')) renderApks(); if ($('#page-automation').classList.contains('on') && !document.activeElement.closest('#page-automation')) renderAutomation(); });

// ---------- pairing (Android 11+) ----------
let pairTimer = null;
$('#pairBtn').onclick = async () => {
  openModal('Pair with Wireless debugging (Android 11+)', `
    <div class="cols">
      <div><h3>QR code</h3><div id="qrBox" class="dim">Checking mDNS…</div><div id="qrStatus" class="dim" style="margin-top:8px"></div></div>
      <div><h3>Pairing code</h3>
        <div class="dim" style="margin-bottom:8px">On the phone: Developer options → Wireless debugging → Pair device with pairing code.</div>
        <div class="form"><span>IP:port shown with the code</span><input type="text" id="pAddr" placeholder="192.168.1.50:37123"><span>6-digit code</span><input type="text" id="pCode" maxlength="6"><span>IP:port on Wireless debugging screen</span><input type="text" id="pConn" placeholder="optional, e.g. 192.168.1.50:41234"></div>
        <div class="bar" style="margin-top:10px"><button class="primary" id="pGo">Pair</button></div><div id="pOut" class="dim"></div>
        <div class="dim" style="margin-top:10px;font-size:12px">After pairing, the panel switches the phone to port 5555 so it behaves like a quick-connected phone.</div></div>
    </div>`);
  $('#pGo').onclick = async () => {
    $('#pOut').textContent = 'Pairing…';
    try { const r = await api('/api/pair', { address: $('#pAddr').value.trim(), code: $('#pCode').value.trim(), connectAddress: $('#pConn').value.trim() }); $('#pOut').innerHTML = `<span class="okc">${esc(r.msg)}</span>`; refresh(); }
    catch (e) { $('#pOut').innerHTML = `<span class="bad">${esc(e.message)}</span>`; }
  };
  if (!(await checkMdnsQuiet())) { $('#qrBox').innerHTML = 'QR pairing needs mDNS in adb. Turn it on with <b>Settings → Restart adb with mDNS</b>, or use the pairing code.'; return; }
  const r = await api('/api/pair/qr', {});
  $('#qrBox').innerHTML = `<div class="qr">${r.svg}</div><div class="dim" style="margin-top:6px">Phone: Wireless debugging → Pair device with QR code. Must be on the same Wi-Fi.</div>`;
  clearInterval(pairTimer);
  pairTimer = setInterval(async () => {
    if (!$('#qrStatus')) return clearInterval(pairTimer);
    const s = await api('/api/pair/qr');
    $('#qrStatus').innerHTML = `<span class="${s.status === 'done' ? 'okc' : s.status === 'error' || s.status === 'expired' ? 'bad' : 'dim'}">${esc(s.status)}: ${esc(s.msg)}</span>`;
    if (['done', 'error', 'expired'].includes(s.status)) { clearInterval(pairTimer); refresh(); }
  }, 1500);
};
async function checkMdnsQuiet() { try { return (await api('/api/mdns')).ok; } catch { return false; } }
window.addEventListener('modalclose', () => clearInterval(pairTimer));
