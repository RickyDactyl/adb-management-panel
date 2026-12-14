// Core UI: state, API, devices table, bulk actions, tasks, device details
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const token = new URLSearchParams(location.search).get('token') || localStorage.getItem('adbToken') || '';
if (token) localStorage.setItem('adbToken', token);
const S = { devices: [], settings: null, presets: [], jobs: [], watch: [], apks: [], scrcpy: false };
const selected = new Set();
const taskStore = new Map();
let editing = false;

async function api(p, body, raw) {
  const opt = { method: body !== undefined ? 'POST' : 'GET', headers: { 'x-token': token } };
  if (body !== undefined) { opt.body = raw ? body : JSON.stringify(body); if (!raw) opt.headers['content-type'] = 'application/json'; }
  const r = await fetch(p, opt);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const wsUrl = (p) => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${p}${p.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
function toast(msg, ms = 4500) { const t = $('#toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = 'none'), ms); }
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jsq = (s) => esc(JSON.stringify(String(s)));
const online = (d) => d && d.state === 'device';
const devBySerial = (s) => S.devices.find((d) => d.serial === s);
const label = (s) => { const d = devBySerial(s); return d && d.name ? `${d.name} · ${s}` : s; };
const fmtTime = (t) => (t ? new Date(t).toLocaleString() : '–');
const fmtDur = (sec) => { if (sec == null) return '–'; const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60); return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`; };
const fmtSize = (n) => (n > 1 << 30 ? (n / (1 << 30)).toFixed(1) + ' GB' : n > 1 << 20 ? (n / (1 << 20)).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(0) + ' KB' : n + ' B');
const allTags = () => [...new Set(S.devices.flatMap((d) => d.tags || []))].sort();
const selSerials = (onlineOnly = true) => [...selected].filter((s) => !onlineOnly || online(devBySerial(s)));
function needSel() { const s = selSerials(); if (!s.length) { toast('Select online devices first.'); return null; } return s; }

// ---------- modal ----------
function openModal(title, html, extra = '') { $('#modal .box').classList.remove('wide'); $('#mTitle').textContent = title; $('#mBody').innerHTML = html; $('#mExtra').innerHTML = extra; $('#modal').classList.add('on'); }
function closeModal() { $('#modal').classList.remove('on'); $('#mBody').innerHTML = ''; window.dispatchEvent(new Event('modalclose')); }
$('#mClose').onclick = closeModal;
$('#modal').onclick = (e) => { if (e.target.id === 'modal') closeModal(); };
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('#modal').classList.contains('on') && !window.liveActive) closeModal(); });
function promptModal(title, fields, onOk) {
  openModal(title, `<div class="form">${fields.map((f) => `<span>${esc(f.label)}</span>${f.type === 'textarea' ? `<textarea id="pm_${f.id}" rows="${f.rows || 10}">${esc(f.value || '')}</textarea>` : f.type === 'select' ? `<select id="pm_${f.id}">${f.options.map((o) => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join('')}</select>` : `<input type="${f.type || 'text'}" id="pm_${f.id}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}">`}`).join('')}</div><div class="bar" style="margin-top:12px"><button class="primary" id="pmOk">Run</button></div>`);
  const first = $(`#pm_${fields[0].id}`); first && first.focus();
  $('#pmOk').onclick = () => { const v = {}; fields.forEach((f) => (v[f.id] = $(`#pm_${f.id}`).value)); onOk(v); };
}

// ---------- tasks ----------
function showTask(id) {
  const render = () => {
    const t = taskStore.get(id);
    if (!t || !$('#modal').classList.contains('on') || $('#mBody').dataset.task != id) return;
    const ok = t.devices.filter((d) => d.status === 'ok').length, fail = t.devices.filter((d) => d.status === 'fail').length;
    $('#mTitle').textContent = `#${t.id} ${t.title}`;
    $('#mExtra').innerHTML = `<span class="pill s-${t.status === 'done' ? 'done' : 'running'}">${t.status}</span> <span class="dim">${ok} ok · ${fail} failed · ${t.devices.length} total</span>`;
    const stages = [...new Set(t.devices.map((d) => d.stage))];
    $('#mBody').innerHTML = t.devices.map((d) => `<div><span class="pill s-${d.status}">${d.status}</span> ${stages.length > 1 ? `<span class="dim">stage ${d.stage + 1}</span> ` : ''}<b>${esc(label(d.serial))}</b><pre>${esc(d.out || '')}</pre></div>`).join('');
  };
  openModal('Task', '');
  $('#mBody').dataset.task = id;
  render();
  if (!taskStore.get(id)) api('/api/task?id=' + id).then((t) => { taskStore.set(id, t); render(); });
  showTask.render = render;
}
function onTask(t) {
  taskStore.set(t.id, t);
  if ($('#mBody').dataset.task == t.id && showTask.render) {
    const pres = $$('#mBody pre'); const atBottom = pres.map((p) => p.scrollTop + p.clientHeight >= p.scrollHeight - 5);
    showTask.render();
    $$('#mBody pre').forEach((p, i) => { if (atBottom[i] !== false) p.scrollTop = p.scrollHeight; });
  }
  renderTasks();
}
async function startTask(p, body, raw) {
  try {
    const t = await api(p, body, raw);
    if (t && t.id) { taskStore.set(t.id, t); showTask(t.id); } else if (t && t.error) toast(t.error);
    return t;
  } catch (e) { toast('Error: ' + e.message); }
}
function renderTasks() {
  const list = [...taskStore.values()].sort((a, b) => b.id - a.id);
  const running = list.filter((t) => t.status !== 'done').length;
  $('#taskBadge').style.display = running ? '' : 'none'; $('#taskBadge').textContent = running;
  if (!$('#page-tasks').classList.contains('on')) return;
  $('#taskRows').innerHTML = list.map((t) => {
    const n = t.devices.length, done = t.devices.filter((d) => !['pending', 'running'].includes(d.status)).length, fail = t.devices.filter((d) => d.status === 'fail').length;
    return `<tr><td>${t.id}</td><td class="link" onclick="showTask(${t.id})">${esc(t.title)}</td><td class="dim">${esc(typeof t.actor === 'string' ? t.actor : t.actor?.ip || '')}</td><td>${fmtTime(t.created)}</td><td>${done}/${n}${fail ? ` <span class="bad">${fail} failed</span>` : ''}</td><td><span class="pill s-${t.status === 'done' ? (fail ? 'fail' : 'done') : 'running'}">${t.status}</span></td></tr>`;
  }).join('') || '<tr><td colspan="6" class="dim">No tasks yet.</td></tr>';
}

// ---------- events socket ----------
function connectEvents() {
  const ws = new WebSocket(wsUrl('/ws/events'));
  ws.onmessage = (m) => { const e = JSON.parse(m.data); if (e.type === 'task') onTask(e.task); else if (e.type === 'log') addLog(e.entry); };
  ws.onclose = () => setTimeout(connectEvents, 3000);
}
function addLog(e) {
  const el = $('#log'), atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 5;
  el.insertAdjacentHTML('beforeend', `<div class="logline ${e.level}">${new Date(e.t).toLocaleTimeString()}  ${esc(e.msg)}</div>`);
  while (el.children.length > 400) el.firstChild.remove();
  if (atBottom) el.scrollTop = el.scrollHeight;
}

// ---------- state + devices table ----------
async function refresh() {
  try {
    const j = await api('/api/state');
    Object.assign(S, j);
    $('#autoQC').checked = j.settings.autoQuickConnect;
    $('#autoRC').checked = j.settings.autoReconnect;
    const b = $('#adbBanner');
    b.style.display = j.adbOk ? 'none' : 'block'; b.textContent = 'adb problem: ' + j.adbError;
    if (!editing) render();
    window.dispatchEvent(new Event('state'));
  } catch (e) { $('#rows').innerHTML = `<tr><td colspan="17" class="dim">Error: ${esc(e.message)}</td></tr>`; }
}
function alertsOf(d) {
  const m = d.metrics, a = S.settings.alerts, out = [];
  if (!m || !online(d)) return out;
  if (m.temp >= a.tempMax) out.push('hot');
  if (m.batt <= a.battLow && !m.charging) out.push('battery');
  if (m.storage !== undefined && 100 - m.storage <= a.storageLowPct) out.push('storage');
  return out;
}
function fillSelect(sel, items, keep = true) {
  const v = sel.value;
  sel.innerHTML = items.map(([val, txt]) => `<option value="${esc(val)}">${esc(txt)}</option>`).join('');
  if (keep && items.some(([val]) => val === v)) sel.value = v;
}
function render() {
  const D = S.devices;
  $('#sTotal').textContent = new Set(D.map((d) => d.key)).size;
  $('#sWifi').textContent = D.filter((d) => d.transport === 'wifi' && online(d)).length;
  $('#sUsb').textContent = D.filter((d) => d.transport === 'usb').length;
  $('#sOff').textContent = D.filter((d) => ['offline', 'disconnected'].includes(d.state)).length;
  $('#sUnauth').textContent = D.filter((d) => d.state === 'unauthorized').length;
  $('#sHot').textContent = D.filter((d) => alertsOf(d).length).length;
  fillSelect($('#tagFilter'), [['', 'All tags'], ...allTags().map((t) => [t, t])]);
  fillSelect($('#presetRun'), [['', 'Run preset…'], ...S.presets.map((p) => [p.id, p.name])]);
  const q = $('#filter').value.toLowerCase(), sf = $('#stateFilter').value, tf = $('#tagFilter').value;
  const list = D.filter((d) => {
    if (q && ![d.name, d.model, d.serial, d.ip, d.manufacturer, ...(d.tags || [])].join(' ').toLowerCase().includes(q)) return false;
    if (tf && !(d.tags || []).includes(tf)) return false;
    if (sf === 'online') return online(d);
    if (sf === 'wifi') return d.transport === 'wifi';
    if (sf === 'usb') return d.transport === 'usb';
    if (sf === 'down') return !online(d);
    if (sf === 'alert') return alertsOf(d).length > 0;
    return true;
  }).sort((a, b) => (online(b) - online(a)) || (a.name || a.serial).localeCompare(b.name || b.serial, undefined, { numeric: true }));
  const live = new Set(D.map((d) => d.serial));
  for (const s of selected) if (!live.has(s)) selected.delete(s);
  $('#rows').innerHTML = list.length ? list.map((d) => {
    const m = d.metrics || {}, on = online(d), al = alertsOf(d), a = S.settings.alerts;
    const bat = d.battery == null && m.batt == null ? '–' : `<span class="${(m.batt ?? d.battery) <= a.battLow ? 'bad' : (m.batt ?? d.battery) < 40 ? 'warnc' : ''}">${m.batt ?? d.battery}%</span>${m.charging ? ' ⚡' : ''}`;
    const cell = (v, suffix, bad) => (v == null || !on ? '<span class="dim">–</span>' : `<span class="${bad ? 'bad' : ''}">${v}${suffix}</span>`);
    return `<tr>
      <td><input type="checkbox" class="sel" data-s="${esc(d.serial)}" ${selected.has(d.serial) ? 'checked' : ''}></td>
      <td><input class="name" style="background:transparent;border-color:transparent;width:140px" data-key="${esc(d.key)}" data-s="${esc(d.serial)}" value="${esc(d.name)}" placeholder="${esc(d.model || 'unnamed')}"></td>
      <td>${(d.tags || []).map((t) => `<span class="tag" onclick="selectTag(${jsq(t)})">${esc(t)}</span>`).join('')}</td>
      <td><span class="pill s-${esc(d.state)}">${esc(d.state === 'device' ? 'online' : d.state)}</span>${al.map((x) => ` <span class="pill s-fail">${x}</span>`).join('')}</td>
      <td class="t-${d.transport}">${d.transport === 'wifi' ? 'Wi-Fi' : 'USB'}</td>
      <td class="dim mono">${esc(d.serial)}</td>
      <td>${esc([d.manufacturer, d.model].filter(Boolean).join(' '))}</td>
      <td>${esc(d.android)}</td><td>${bat}</td>
      <td>${cell(m.temp, '°', m.temp >= a.tempMax)}</td><td>${cell(m.cpu, '%')}</td><td>${cell(m.mem, '%')}</td>
      <td>${cell(m.storage, '%', m.storage !== undefined && 100 - m.storage <= a.storageLowPct)}</td>
      <td>${cell(m.rssi, ' dBm', m.rssi < -80)}</td><td>${on ? fmtDur(m.uptime) : '<span class="dim">–</span>'}</td>
      <td>${d.drops24h ? `<span class="${d.drops24h > 3 ? 'bad' : 'warnc'}">${d.drops24h}</span>` : '<span class="dim">0</span>'}</td>
      <td>
        <button class="sm" onclick="showDevice(${jsq(d.key)})">Details</button>
        ${d.transport === 'usb' && on ? `<button class="sm" onclick="quick([${jsq(d.serial)}])">→ Wi-Fi</button>` : ''}
        ${on ? `<button class="sm" onclick="openLive(${jsq(d.serial)})">Live</button>` : ''}
        ${!on && d.state !== 'unauthorized' && d.transport === 'wifi' ? `<button class="sm" onclick="connectAddr(${jsq(d.serial)})">Connect</button>` : ''}
      </td></tr>`;
  }).join('') : '<tr><td colspan="17" class="dim">No devices. Plug a phone in with USB debugging on, then press Quick Connect.</td></tr>';
  $('#selCount').textContent = `${selected.size} selected`;
}
function selectTag(t) { S.devices.filter((d) => (d.tags || []).includes(t)).forEach((d) => selected.add(d.serial)); render(); window.dispatchEvent(new Event('selection')); }

// ---------- connection actions ----------
async function quick(serials) {
  const btn = $('#qc'); btn.disabled = true; btn.textContent = '⏳ Connecting…';
  try {
    const { results } = await api('/api/quick-connect', { serials });
    if (!results.length) toast('No USB devices found. Check the cable and USB debugging.');
    else { const ok = results.filter((r) => r.ok).length; toast(`Quick connect: ${ok}/${results.length} switched to Wi-Fi.${ok ? ' You can unplug those now.' : ''}`, 6000); }
    if (results.some((r) => !r.ok)) openModal('Quick connect', results.map((r) => `<div><span class="pill s-${r.ok ? 'ok' : 'fail'}">${r.ok ? 'ok' : 'fail'}</span> <b>${esc(r.serial)}</b><pre>${esc(r.msg)}</pre></div>`).join(''));
  } catch (e) { toast('Error: ' + e.message); }
  btn.disabled = false; btn.textContent = '⚡ Quick Connect USB';
  refresh();
}
async function connectAddr(a) {
  try { const r = await api('/api/connect', { address: a }); toast(r.ok ? 'Connected ' + a : 'Failed: ' + r.msg); } catch (e) { toast('Error: ' + e.message); }
  refresh();
}
$('#qc').onclick = () => quick();
$('#connectBtn').onclick = () => { const a = $('#addr').value.trim(); if (a) connectAddr(a); };
$('#addr').onkeydown = (e) => { if (e.key === 'Enter') $('#connectBtn').click(); };
$('#reconnectBtn').onclick = async () => { toast('Reconnecting saved devices…'); const { results } = await api('/api/reconnect', {}); toast(`Reconnected ${results.filter((r) => r.ok).length}/${results.length}`); refresh(); };
$('#autoQC').onchange = (e) => api('/api/settings', { autoQuickConnect: e.target.checked });
$('#autoRC').onchange = (e) => api('/api/settings', { autoReconnect: e.target.checked });

// ---------- table events ----------
$('#filter').oninput = render; $('#stateFilter').onchange = render; $('#tagFilter').onchange = render;
$('#all').onchange = (e) => { $$('.sel').forEach((c) => { c.checked = e.target.checked; c.checked ? selected.add(c.dataset.s) : selected.delete(c.dataset.s); }); render(); window.dispatchEvent(new Event('selection')); };
$('#selNone').onclick = () => { selected.clear(); $('#all').checked = false; render(); window.dispatchEvent(new Event('selection')); };
$('#selTag').onclick = () => {
  const tags = allTags();
  if (!tags.length) return toast('No tags yet. Select devices and press Tags.');
  openModal('Select devices by tag', tags.map((t) => `<button style="margin:3px" onclick="selectTag(${jsq(t)});closeModal()">${esc(t)} <span class="dim">${S.devices.filter((d) => (d.tags || []).includes(t)).length}</span></button>`).join(''));
};
$('#rows').addEventListener('change', (e) => {
  if (e.target.classList.contains('sel')) { e.target.checked ? selected.add(e.target.dataset.s) : selected.delete(e.target.dataset.s); $('#selCount').textContent = `${selected.size} selected`; window.dispatchEvent(new Event('selection')); }
});
$('#rows').addEventListener('focusin', (e) => { if (e.target.classList.contains('name')) editing = true; });
$('#rows').addEventListener('focusout', async (e) => {
  if (!e.target.classList.contains('name')) return;
  editing = false;
  await api('/api/device/update', { key: e.target.dataset.key, serial: e.target.dataset.s, name: e.target.value.trim() });
  refresh();
});
$('#rows').addEventListener('keydown', (e) => { if (e.target.classList.contains('name') && e.key === 'Enter') e.target.blur(); });

// ---------- bulk actions ----------
$('#presetRun').onchange = (e) => {
  const id = e.target.value; e.target.value = '';
  const s = needSel(); if (!s || !id) return;
  startTask('/api/action', { type: 'preset', presetId: id, serials: s });
};
let fileAction = null;
$('#fileInput').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (f && fileAction) fileAction(f);
};
function pickFile(accept, fn) { fileAction = fn; $('#fileInput').accept = accept; $('#fileInput').click(); }

const bulk = {
  shell: (s) => promptModal(`Shell on ${s.length} device(s)`, [{ id: 'cmd', label: 'Command', placeholder: 'getprop ro.product.model' }], (v) => v.cmd && startTask('/api/action', { type: 'shell', cmd: v.cmd, serials: s })),
  script: (s) => promptModal(`Run script on ${s.length} device(s)`, [{ id: 'name', label: 'Name', placeholder: 'optional' }, { id: 'script', label: 'Script (sh)', type: 'textarea', rows: 14, value: '#!/system/bin/sh\necho "hello from $(getprop ro.product.model)"\n' }, { id: 'timeoutSec', label: 'Timeout seconds', type: 'number', value: '600' }],
    (v) => startTask('/api/script', { ...v, serials: s })),
  install: (s) => {
    if (!S.apks.length) return toast('Upload an APK on the APK library tab first.');
    promptModal(`Install on ${s.length} device(s)`, [{ id: 'apkId', label: 'APK', type: 'select', options: S.apks.map((a) => [a.id, `${a.label} ${a.versionName || ''}`]) }], (v) => startTask('/api/action', { type: 'install', apkId: v.apkId, serials: s }));
  },
  push: (s) => pickFile('', (f) => promptModal(`Push ${f.name} to ${s.length} device(s)`, [{ id: 'dir', label: 'Folder on phone', value: '/sdcard/Download' }],
    (v) => startTask(`/api/files/push?serials=${encodeURIComponent(s.join(','))}&dir=${encodeURIComponent(v.dir)}&name=${encodeURIComponent(f.name)}`, f, true))),
  setup: (s) => { if (confirm(`Apply the new phone setup profile to ${s.length} device(s)? Edit it under Settings.`)) startTask('/api/action', { type: 'setup', serials: s }); },
  cleanup: (s) => startTask('/api/action', { type: 'cleanup', serials: s }),
  reboot: (s) => promptModal(`Reboot ${s.length} device(s)`, [{ id: 'mode', label: 'Mode', type: 'select', options: [['', 'Normal'], ['recovery', 'Recovery'], ['bootloader', 'Bootloader']] }], (v) => startTask('/api/action', { type: 'reboot', mode: v.mode, serials: s })),
  mirror: (s) => openLive(s[0], s.slice(1)),
};
$$('[data-bulk]').forEach((b) => (b.onclick = async () => {
  const act = b.dataset.bulk;
  if (act === 'disconnect' || act === 'forget' || act === 'tags') {
    const sel = [...selected];
    if (!sel.length) return toast('Select devices first.');
    const keys = [...new Set(sel.map((s) => devBySerial(s)?.key).filter(Boolean))];
    if (act === 'disconnect') { await api('/api/disconnect', { serials: sel.filter((s) => s.includes(':') || s.includes('_adb')) }); toast('Disconnected'); }
    if (act === 'forget') { if (!confirm(`Forget ${keys.length} device(s)? They are disconnected and removed from the saved list.`)) return; await api('/api/forget', { keys }); selected.clear(); }
    if (act === 'tags') {
      openModal(`Tags for ${keys.length} device(s)`, `<div class="bar"><input type="text" id="tgAdd" placeholder="tag to add, e.g. rackA"><button class="primary" id="tgAddB">Add</button></div><div>${allTags().map((t) => `<span class="tag" onclick="removeTag(${jsq(t)})" title="remove from selected">${esc(t)} ✕</span>`).join('') || '<span class="dim">No tags yet.</span>'}</div>`);
      $('#tgAddB').onclick = async () => { const t = $('#tgAdd').value.trim(); if (!t) return; await api('/api/tags/bulk', { keys, add: [t] }); closeModal(); refresh(); };
      window.removeTag = async (t) => { await api('/api/tags/bulk', { keys, remove: [t] }); closeModal(); refresh(); };
      return;
    }
    return refresh();
  }
  const s = needSel(); if (s) bulk[act](s);
}));

// ---------- device details: charts + history ----------
function lineChart(title, pts, key, unit, { min, max } = {}) {
  const vals = pts.filter((p) => p[key] != null);
  const last = vals.length ? vals[vals.length - 1][key] : null;
  if (vals.length < 2) return `<div class="chart"><div class="t"><span>${title}</span><b>${last ?? '–'}${last != null ? unit : ''}</b></div><div class="dim" style="height:110px;display:flex;align-items:center;justify-content:center">Collecting data…</div></div>`;
  const W = 300, H = 110, pl = 30, pr = 6, pt = 6, pb = 18;
  const t0 = vals[0].t, t1 = vals[vals.length - 1].t;
  let lo = min ?? Math.min(...vals.map((p) => p[key])), hi = max ?? Math.max(...vals.map((p) => p[key]));
  if (hi === lo) { hi += 1; lo -= 1; }
  const x = (t) => pl + ((t - t0) / Math.max(1, t1 - t0)) * (W - pl - pr), y = (v) => pt + (1 - (v - lo) / (hi - lo)) * (H - pt - pb);
  const d = vals.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p[key]).toFixed(1)}`).join('');
  const ticks = [lo, (lo + hi) / 2, hi];
  const fmtT = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const data = esc(JSON.stringify(vals.map((p) => [p.t, p[key]])));
  return `<div class="chart" data-pts="${data}" data-unit="${esc(unit)}" data-geo="${[W, H, pl, pr, pt, pb, t0, t1, lo, hi].join(',')}">
    <div class="t"><span>${title}</span><b>${last}${unit}</b></div>
    <svg viewBox="0 0 ${W} ${H}">
      ${ticks.map((v) => `<line x1="${pl}" x2="${W - pr}" y1="${y(v)}" y2="${y(v)}" stroke="#262b36" stroke-width="1"/><text x="${pl - 4}" y="${y(v) + 3}" fill="#8b93a7" font-size="9" text-anchor="end">${Math.round(v)}</text>`).join('')}
      <text x="${pl}" y="${H - 4}" fill="#8b93a7" font-size="9">${fmtT(t0)}</text><text x="${W - pr}" y="${H - 4}" fill="#8b93a7" font-size="9" text-anchor="end">${fmtT(t1)}</text>
      <path d="${d}" fill="none" stroke="#3b82f6" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/>
      <line class="xh" y1="${pt}" y2="${H - pb}" stroke="#8b93a7" stroke-width="1" vector-effect="non-scaling-stroke" style="display:none"/>
      <circle class="dot" r="3.5" fill="#3b82f6" stroke="#1d212b" stroke-width="2" style="display:none"/>
    </svg><div class="tip"></div></div>`;
}
function wireCharts(root) {
  $$('.chart[data-pts]', root).forEach((c) => {
    const pts = JSON.parse(c.dataset.pts), [W, H, pl, pr, pt, pb, t0, t1, lo, hi] = c.dataset.geo.split(',').map(Number);
    const svg = $('svg', c), xh = $('.xh', c), dot = $('.dot', c), tip = $('.tip', c);
    svg.onmousemove = (e) => {
      const r = svg.getBoundingClientRect(), fx = ((e.clientX - r.left) / r.width) * W;
      const t = t0 + ((fx - pl) / (W - pl - pr)) * (t1 - t0);
      let best = pts[0]; for (const p of pts) if (Math.abs(p[0] - t) < Math.abs(best[0] - t)) best = p;
      const px = pl + ((best[0] - t0) / Math.max(1, t1 - t0)) * (W - pl - pr), py = pt + (1 - (best[1] - lo) / (hi - lo)) * (H - pt - pb);
      xh.setAttribute('x1', px); xh.setAttribute('x2', px); xh.style.display = '';
      dot.setAttribute('cx', px); dot.setAttribute('cy', py); dot.style.display = '';
      tip.style.display = 'block'; tip.textContent = `${new Date(best[0]).toLocaleTimeString()}  ${best[1]}${c.dataset.unit}`;
      tip.style.left = Math.min(c.clientWidth - tip.offsetWidth - 4, (px / W) * r.width + 14) + 'px'; tip.style.top = '24px';
    };
    svg.onmouseleave = () => { xh.style.display = dot.style.display = tip.style.display = 'none'; };
  });
}
async function showDevice(key) {
  const d = S.devices.find((x) => x.key === key) || {};
  const { series, history } = await api('/api/metrics?key=' + encodeURIComponent(key));
  const on = online(d);
  openModal(`${d.name || d.model || key}`, `
    <div class="bar">
      <span class="pill s-${esc(d.state)}">${esc(d.state === 'device' ? 'online' : d.state)}</span>
      <span class="dim mono">${esc(key)} · ${esc(d.serial)}</span><span class="grow"></span>
      ${on ? `<button onclick="openLive(${jsq(d.serial)})">Live</button><button onclick="shot(${jsq(d.serial)})">Screenshot</button>
      <button onclick="gotoLogcat(${jsq(d.serial)})">Logcat</button><button onclick="gotoFiles(${jsq(d.serial)})">Files</button><button onclick="gotoApps(${jsq(d.serial)})">Apps</button>` : ''}
    </div>
    <div class="charts">
      ${lineChart('Battery', series, 'batt', '%', { min: 0, max: 100 })}
      ${lineChart('Battery temperature', series, 'temp', '°C')}
      ${lineChart('CPU', series, 'cpu', '%', { min: 0, max: 100 })}
      ${lineChart('RAM used', series, 'mem', '%', { min: 0, max: 100 })}
      ${lineChart('Storage used', series, 'storage', '%', { min: 0, max: 100 })}
      ${lineChart('Wi-Fi signal', series, 'rssi', ' dBm')}
    </div>
    <h3>Connection history</h3>
    <div class="dim" style="margin-bottom:6px">${d.drops24h || 0} drop(s) in the last 24 h. A high count often means a bad cable, USB port, router or phone.</div>
    <div class="scroll" style="max-height:220px;overflow:auto"><table><tbody>${history.slice().reverse().map((h) => `<tr><td>${fmtTime(h.t)}</td><td><span class="pill s-${h.ev === 'up' ? 'ok' : 'fail'}">${h.ev === 'up' ? 'online' : 'dropped'}</span></td></tr>`).join('') || '<tr><td class="dim">No events yet.</td></tr>'}</tbody></table></div>`);
  wireCharts($('#mBody'));
}
async function shot(serial) {
  openModal('Screenshot · ' + label(serial), '<div class="dim">Capturing…</div>');
  const r = await fetch('/api/screenshot?serial=' + encodeURIComponent(serial), { headers: { 'x-token': token } });
  if (!r.ok) return ($('#mBody').innerHTML = '<div class="dim">Screenshot failed.</div>');
  $('#mBody').innerHTML = `<img style="max-height:80vh;max-width:100%" src="${URL.createObjectURL(await r.blob())}">`;
}

// ---------- nav ----------
function showPage(p) {
  $$('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.page === p));
  $$('.page').forEach((s) => s.classList.toggle('on', s.id === 'page-' + p));
  window.dispatchEvent(new CustomEvent('page', { detail: p }));
  if (p === 'tasks') renderTasks();
}
$$('#nav button').forEach((b) => (b.onclick = () => showPage(b.dataset.page)));

api('/api/tasks').then((l) => l.forEach((t) => taskStore.set(t.id, t))).then(renderTasks);
api('/api/logs').then((l) => l.forEach(addLog));
connectEvents();
refresh();
setInterval(refresh, 4000);
