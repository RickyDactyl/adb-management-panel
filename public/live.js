// Live view: scrcpy H.264 over WebSocket decoded with WebCodecs, control, mirror, screens grid
const canDecode = () => typeof VideoDecoder !== 'undefined' && S.scrcpy;

class ScrcpyView {
  constructor(canvas, serial, { maxSize = 1024, fps = 30, bitrate = 4000000, control = true, onSize, onStatus } = {}) {
    Object.assign(this, { canvas, serial, maxSize, fps, bitrate, control, onSize, onStatus });
    this.ctx = canvas.getContext('2d');
    this.buf = new Uint8Array(0); this.gotMeta = false; this.w = 0; this.h = 0;
    this.config = null; this.pendingConfig = false; this.codec = null; this.decoder = null; this.needKey = true;
  }
  start() {
    const p = `/ws/live?serial=${encodeURIComponent(this.serial)}&maxSize=${this.maxSize}&fps=${this.fps}&bitrate=${this.bitrate}&control=${this.control ? 1 : 0}`;
    this.ws = new WebSocket(wsUrl(p));
    this.ws.binaryType = 'arraybuffer';
    this.ws.onmessage = (m) => {
      if (typeof m.data === 'string') { const j = JSON.parse(m.data); if (j.error) this.onStatus && this.onStatus('error', j.error); else if (j.ready) this.onStatus && this.onStatus('ready'); return; }
      this.push(new Uint8Array(m.data));
    };
    this.ws.onclose = () => { this.onStatus && this.onStatus('closed'); };
  }
  stop() { this.stopped = true; try { this.ws && this.ws.close(); } catch {} try { this.decoder && this.decoder.state !== 'closed' && this.decoder.close(); } catch {} }
  push(chunk) {
    const n = new Uint8Array(this.buf.length + chunk.length); n.set(this.buf); n.set(chunk, this.buf.length); this.buf = n;
    let off = 0;
    if (!this.gotMeta) { if (this.buf.length < 76) return; off = 76; this.gotMeta = true; }
    while (this.buf.length - off >= 12) {
      const v = new DataView(this.buf.buffer, this.buf.byteOffset + off, 12);
      const ptsFlags = v.getBigUint64(0), size = v.getUint32(8);
      if (this.buf.length - off - 12 < size) break;
      const data = this.buf.slice(off + 12, off + 12 + size);
      off += 12 + size;
      this.packet(ptsFlags, data);
    }
    this.buf = this.buf.slice(off);
  }
  packet(ptsFlags, data) {
    const isConfig = (ptsFlags >> 63n) & 1n, isKey = (ptsFlags >> 62n) & 1n;
    if (isConfig) {
      this.config = data; this.pendingConfig = true;
      const codec = codecFromConfig(data);
      if (codec && codec !== this.codec) { this.codec = codec; this.makeDecoder(); }
      return;
    }
    if (!this.decoder || this.decoder.state !== 'configured') return;
    if (this.needKey && !isKey) return;
    let payload = data;
    if (this.pendingConfig && isKey && this.config) { payload = new Uint8Array(this.config.length + data.length); payload.set(this.config); payload.set(data, this.config.length); this.pendingConfig = false; }
    this.needKey = false;
    try { this.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: Number(ptsFlags & 0x3fffffffffffffffn), data: payload })); }
    catch { this.resetDecoder(); }
  }
  makeDecoder() {
    try { this.decoder && this.decoder.state !== 'closed' && this.decoder.close(); } catch {}
    this.decoder = new VideoDecoder({
      output: (frame) => {
        const w = frame.displayWidth, h = frame.displayHeight;
        if (w !== this.w || h !== this.h) { this.w = w; this.h = h; this.canvas.width = w; this.canvas.height = h; this.onSize && this.onSize(w, h); }
        this.ctx.drawImage(frame, 0, 0); frame.close();
      },
      error: () => { if (!this.stopped) setTimeout(() => this.resetDecoder(), 0); },
    });
    this.decoder.configure({ codec: this.codec, optimizeForLatency: true });
    this.needKey = true; this.pendingConfig = true;
  }
  resetDecoder() { if (this.stopped || !this.codec) return; this.makeDecoder(); }
  // ----- control messages (scrcpy 3.x wire format) -----
  sendCtl(buf) { if (this.ws && this.ws.readyState === 1 && this.control) this.ws.send(buf); }
  touch(action, x, y) {
    if (!this.w) return;
    const b = new ArrayBuffer(32), v = new DataView(b);
    v.setUint8(0, 2); v.setUint8(1, action); v.setBigInt64(2, -2n);
    v.setInt32(10, Math.round(x)); v.setInt32(14, Math.round(y)); v.setUint16(18, this.w); v.setUint16(20, this.h);
    v.setUint16(22, action === 1 ? 0 : 0xffff); v.setUint32(24, 0); v.setUint32(28, 0);
    this.sendCtl(b);
  }
  key(keycode) {
    for (const action of [0, 1]) { const b = new ArrayBuffer(14), v = new DataView(b); v.setUint8(0, 0); v.setUint8(1, action); v.setUint32(2, keycode); v.setUint32(6, 0); v.setUint32(10, 0); this.sendCtl(b); }
  }
  text(s) {
    const t = new TextEncoder().encode(s), b = new Uint8Array(5 + t.length);
    b[0] = 1; new DataView(b.buffer).setUint32(1, t.length); b.set(t, 5); this.sendCtl(b.buffer);
  }
}
function codecFromConfig(d) {
  for (let i = 0; i + 4 < d.length; i++) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1 && (d[i + 3] & 0x1f) === 7) {
      const h = (x) => x.toString(16).padStart(2, '0');
      return `avc1.${h(d[i + 4])}${h(d[i + 5])}${h(d[i + 6])}`;
    }
  }
  return null;
}

// screenshot fallback that fakes the same interface
class ShotView {
  constructor(canvas, serial, { interval = 1000, onSize, onStatus } = {}) { Object.assign(this, { canvas, serial, interval, onSize, onStatus }); this.w = 0; this.h = 0; }
  async loop() {
    while (!this.stopped) {
      try {
        const r = await fetch('/api/screenshot?serial=' + encodeURIComponent(this.serial), { headers: { 'x-token': token } });
        if (r.ok) {
          const bmp = await createImageBitmap(await r.blob());
          if (bmp.width !== this.w || bmp.height !== this.h) { this.w = bmp.width; this.h = bmp.height; this.canvas.width = this.w; this.canvas.height = this.h; this.onSize && this.onSize(this.w, this.h); }
          this.canvas.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
          this.onStatus && this.onStatus('ready');
        }
      } catch {}
      await new Promise((res) => setTimeout(res, this.interval));
    }
  }
  start() { this.loop(); }
  stop() { this.stopped = true; }
  touch() {} key() {} text() {}
}

// ---------- live modal ----------
let liveView = null, mirrorTargets = new Set();
const KEYS = { Back: 4, Home: 3, Recents: 187, Power: 26, 'Vol +': 24, 'Vol −': 25, Menu: 82 };
function openLive(serial, mirrorTo = []) {
  closeLive();
  mirrorTargets = new Set(mirrorTo.filter((s) => s !== serial));
  const others = S.devices.filter((d) => online(d) && d.serial !== serial);
  openModal('Live · ' + label(serial), `
    <div class="livewrap">
      <div class="livestage"><canvas id="liveCanvas" width="360" height="760" tabindex="0"></canvas></div>
      <div class="side">
        <div id="liveStatus" class="dim">Starting…</div>
        <select id="liveQ"><option value="720,30,3000000">720p · 30 fps</option><option value="1024,30,6000000" selected>1024p · 30 fps</option><option value="1600,60,12000000">1600p · 60 fps</option><option value="480,15,1000000">480p · data saver</option></select>
        <div class="bar" style="flex-wrap:wrap">${Object.keys(KEYS).map((k) => `<button class="sm" data-key="${KEYS[k]}">${k}</button>`).join('')}</div>
        <div class="bar"><input type="text" id="liveText" placeholder="type text, Enter sends" style="width:150px"></div>
        <div class="dim" style="font-size:12px">Click and drag on the screen to tap and swipe. Typing while the screen is focused sends keys.</div>
        <h3 style="margin-top:10px">Mirror to <span id="mirCount" class="dim"></span></h3>
        <div class="bar"><button class="sm" id="mirAll">All</button><button class="sm" id="mirNone">None</button><button class="sm" id="mirSel">Selected</button></div>
        <div id="mirList" style="max-height:38vh;overflow:auto">${others.map((d) => `<label class="tog" style="display:flex"><input type="checkbox" class="mir" value="${esc(d.serial)}" ${mirrorTargets.has(d.serial) ? 'checked' : ''}> ${esc(d.name || d.model)} <span class="dim mono">${esc(d.serial)}</span></label>`).join('') || '<span class="dim">No other online devices.</span>'}</div>
        <div class="dim" style="font-size:12px">Mirrored phones get the same taps, swipes, keys and text, scaled to their screen size.</div>
      </div>
    </div>`);
  $('#modal .box').classList.add('wide');
  const canvas = $('#liveCanvas');
  // scale the video up or down to the largest size that fits, keeping its shape
  const fit = () => {
    const st = $('.livestage'); if (!st || !canvas.width) return;
    const k = Math.min(st.clientWidth / canvas.width, st.clientHeight / canvas.height);
    canvas.style.width = Math.floor(canvas.width * k) + 'px'; canvas.style.height = Math.floor(canvas.height * k) + 'px';
  };
  const ro = new ResizeObserver(fit); ro.observe($('.livestage'));
  window.addEventListener('modalclose', () => ro.disconnect(), { once: true });
  const updMir = () => { mirrorTargets = new Set($$('.mir').filter((c) => c.checked).map((c) => c.value)); $('#mirCount').textContent = `${mirrorTargets.size} device(s)`; };
  updMir();
  $('#mirList').onchange = updMir;
  $('#mirAll').onclick = () => { $$('.mir').forEach((c) => (c.checked = true)); updMir(); };
  $('#mirNone').onclick = () => { $$('.mir').forEach((c) => (c.checked = false)); updMir(); };
  $('#mirSel').onclick = () => { $$('.mir').forEach((c) => (c.checked = selected.has(c.value))); updMir(); };
  const start = () => {
    if (liveView) liveView.stop();
    const [maxSize, fps, bitrate] = $('#liveQ').value.split(',').map(Number);
    const opts = { maxSize, fps, bitrate, control: true, onSize: fit, onStatus: (s, msg) => { const el = $('#liveStatus'); if (el) el.textContent = s === 'ready' ? (canDecode() ? 'Live' : 'Live (screenshot mode, slower)') : s === 'error' ? 'Error: ' + msg : s; } };
    liveView = canDecode() ? new ScrcpyView(canvas, serial, opts) : new ShotView(canvas, serial, { ...opts, interval: 700 });
    liveView.start();
  };
  $('#liveQ').onchange = start;
  start();
  const mirror = (gesture) => { if (mirrorTargets.size) api('/api/mirror', { serials: [...mirrorTargets], gesture }).catch(() => {}); };
  const pos = (e) => { const r = canvas.getBoundingClientRect(); const nx = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), ny = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)); return { nx, ny, x: nx * liveView.w, y: ny * liveView.h }; };
  let down = null, lastMove = 0;
  canvas.onpointerdown = (e) => { canvas.setPointerCapture(e.pointerId); canvas.focus(); const p = pos(e); down = { ...p, t: Date.now() }; liveView.touch(0, p.x, p.y); };
  canvas.onpointermove = (e) => { if (!down) return; const now = Date.now(); if (now - lastMove < 16) return; lastMove = now; const p = pos(e); liveView.touch(2, p.x, p.y); };
  canvas.onpointerup = canvas.onpointercancel = (e) => {
    if (!down) return;
    const p = pos(e), dt = Date.now() - down.t;
    liveView.touch(1, p.x, p.y);
    const moved = Math.hypot(p.nx - down.nx, p.ny - down.ny) > 0.02;
    mirror(moved || dt > 500 ? { type: 'swipe', x1: down.nx, y1: down.ny, x2: p.nx, y2: p.ny, ms: Math.max(80, dt) } : { type: 'tap', x1: p.nx, y1: p.ny });
    down = null;
  };
  canvas.oncontextmenu = (e) => { e.preventDefault(); liveView.key(4); mirror({ type: 'key', keycode: 4 }); };
  $$('.side [data-key]').forEach((b) => (b.onclick = () => { const k = +b.dataset.key; liveView.key(k); mirror({ type: 'key', keycode: k }); }));
  $('#liveText').onkeydown = (e) => { if (e.key === 'Enter' && e.target.value) { liveView.text(e.target.value); mirror({ type: 'text', text: e.target.value }); e.target.value = ''; } };
  const SPECIAL = { Enter: 66, Backspace: 67, Delete: 112, Tab: 61, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22 };
  canvas.onkeydown = (e) => {
    if (e.key === 'Escape') return;
    e.preventDefault();
    if (SPECIAL[e.key]) { liveView.key(SPECIAL[e.key]); mirror({ type: 'key', keycode: SPECIAL[e.key] }); }
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) { liveView.text(e.key); mirror({ type: 'text', text: e.key }); }
  };
}
function closeLive() { if (liveView) { liveView.stop(); liveView = null; } }
window.addEventListener('modalclose', closeLive);

// ---------- screens grid ----------
const tiles = new Map(); // serial -> {el, view, visible}
let gridPage = 0, gridSig = '';
const io = new IntersectionObserver((entries) => {
  for (const en of entries) { const t = tiles.get(en.target.dataset.serial); if (!t) continue; t.visible = en.isIntersecting; t.visible ? startTile(t) : stopTile(t); }
});
function gridDevices() {
  const tag = $('#gridTag').value;
  return S.devices.filter((d) => online(d) && (!tag || (d.tags || []).includes(tag))).sort((a, b) => (a.name || a.serial).localeCompare(b.name || b.serial, undefined, { numeric: true }));
}
function startTile(t) {
  if (t.view || !$('#page-screens').classList.contains('on')) return;
  const canvas = $('canvas', t.el), size = +$('#tileSize').value;
  // follow the phone's real orientation; landscape tiles take two columns
  const onSize = (w, h) => { canvas.style.aspectRatio = `${w} / ${h}`; t.el.style.gridColumn = w > h ? 'span 2' : ''; };
  const onStatus = (s) => { if (s === 'ready') canvas.title = 'Updated ' + new Date().toLocaleTimeString(); };
  t.view = useVideo()
    ? new ScrcpyView(canvas, t.serial, { maxSize: Math.min(800, Math.max(320, Math.round(size * 2.2 / 16) * 16)), fps: 8, bitrate: 600000, control: false, onSize })
    : new ShotView(canvas, t.serial, { interval: shotIntervalSec() * 1000, onSize, onStatus });
  t.view.start();
}
function stopTile(t) { if (t.view) { t.view.stop(); t.view = null; } }
function stopGrid() { for (const t of tiles.values()) { stopTile(t); io.unobserve(t.el); } tiles.clear(); gridSig = ''; $('#grid').innerHTML = ''; }
function renderGrid(force) {
  if (!$('#page-screens').classList.contains('on')) return;
  fillSelect($('#gridTag'), [['', 'All online'], ...allTags().map((t) => [t, 'Tag: ' + t])]);
  const all = gridDevices(), per = +$('#gridPage').value, pages = Math.max(1, Math.ceil(all.length / per));
  gridPage = Math.min(gridPage, pages - 1);
  $('#gridPageLbl').textContent = `page ${gridPage + 1}/${pages} · ${all.length} online`;
  const list = all.slice(gridPage * per, gridPage * per + per);
  const sig = list.map((d) => d.serial).join('|') + $('#gridMode').value + $('#tileSize').value;
  if (sig === gridSig && !force) { for (const t of tiles.values()) updateTileInfo(t); return; }
  stopGrid(); gridSig = sig;
  $('#grid').style.setProperty('--tile', $('#tileSize').value + 'px');
  for (const d of list) {
    const el = document.createElement('div');
    el.className = 'tile'; el.dataset.serial = d.serial;
    el.innerHTML = '<canvas width="90" height="190"></canvas><div class="cap"></div>';
    $('canvas', el).onclick = () => openLive(d.serial, [...selected].filter((s) => s !== d.serial && online(devBySerial(s))));
    el.addEventListener('change', (e) => {
      if (!e.target.matches('.tsel')) return;
      e.target.checked ? selected.add(d.serial) : selected.delete(d.serial);
      el.classList.toggle('sel', e.target.checked); render();
    });
    $('#grid').appendChild(el);
    const t = { serial: d.serial, el, view: null, visible: false };
    tiles.set(d.serial, t); io.observe(el);
    updateTileInfo(t);
  }
}
// Same details as the Devices table, refreshed with every state update.
const ICON_BATT = '<svg class="ic" viewBox="0 0 16 10" aria-label="Battery"><rect x=".75" y=".75" width="12.5" height="8.5" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="14" y="3" width="1.75" height="4" rx=".6" fill="currentColor"/><rect x="2.5" y="2.5" width="9" height="5" rx=".5" fill="currentColor"/></svg>';
const ICON_TEMP = '<svg class="ic" viewBox="0 0 10 16" aria-label="Temperature"><path d="M3.25 9.6V2.5a1.75 1.75 0 0 1 3.5 0v7.1a3.25 3.25 0 1 1-3.5 0z" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="5" cy="12.25" r="1.6" fill="currentColor"/><path d="M5 11V5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
function updateTileInfo(t) {
  const d = devBySerial(t.serial); if (!d) return;
  const m = d.metrics || {}, a = S.settings.alerts, on = online(d), sel = selected.has(t.serial);
  const batt = m.batt ?? d.battery;
  const ip = d.transport === 'wifi' ? d.serial.split(':')[0] : d.ip || '';
  const stat = (label, v, cls = '') => (v == null || v === '' ? '' : `<span class="st"><span class="dim">${label}</span> <b class="${cls}">${v}</b></span>`);
  t.el.classList.toggle('sel', sel);
  const cap = $('.cap', t.el);
  cap.innerHTML = `
    <div class="row"><input type="checkbox" class="tsel" ${sel ? 'checked' : ''}><span class="nm" title="${esc(d.serial)}">${esc(d.name || d.model || d.serial)}${ip ? `<span class="ip"> - ${esc(ip)}</span>` : ''}</span>
      <span class="sts">      ${stat(ICON_BATT, batt == null ? null : `${batt}%${m.charging ? ' ⚡' : ''}`, batt <= a.battLow ? 'bad' : batt < 40 ? 'warnc' : '')}
      ${on ? stat(ICON_TEMP, m.temp == null ? null : m.temp + '°', m.temp >= a.tempMax ? 'bad' : '') : ''}
      ${on ? stat('CPU', m.cpu == null ? null : m.cpu + '%') : ''}
      ${on ? stat('RAM', m.mem == null ? null : m.mem + '%') : ''}
      ${on ? stat('Disk', m.storage == null ? null : m.storage + '%', m.storage !== undefined && 100 - m.storage <= a.storageLowPct ? 'bad' : '') : ''}
      ${on ? stat('Up', m.uptime == null ? null : fmtDur(m.uptime)) : ''}
      </span><span class="end"><span class="pill s-${esc(d.state)}">${esc(on ? 'online' : d.state)}</span><span class="t-${d.transport}">${d.transport === 'wifi' ? 'Wi-Fi' : 'USB'}</span>${alertsOf(d).map((x) => `<span class="pill s-fail">${x}</span>`).join('')}</span></div>`;
  cap.title = cap.innerText.replace(/\s*\n\s*/g, '  ');
}
$('#gridTag').onchange = () => { gridPage = 0; renderGrid(); };
const useVideo = () => $('#gridMode').value === 'video' && canDecode();
// screenshot interval: 1 second to 1 day, remembered in this browser
const SHOT_MIN = 1, SHOT_MAX = 86400;
function shotIntervalSec() {
  const v = parseFloat($('#shotInt').value) * +$('#shotUnit').value;
  return Number.isFinite(v) ? Math.min(SHOT_MAX, Math.max(SHOT_MIN, Math.round(v))) : 10;
}
function showShotInterval() { $('#shotIntWrap').style.display = useVideo() ? 'none' : ''; }
(() => {
  const saved = +localStorage.getItem('shotIntervalSec') || 10;
  const unit = saved % 3600 === 0 ? 3600 : saved % 60 === 0 ? 60 : 1;
  $('#shotUnit').value = unit; $('#shotInt').value = saved / unit;
})();
$('#shotInt').onchange = $('#shotUnit').onchange = () => {
  const raw = +$('#shotInt').value * +$('#shotUnit').value;
  const sec = shotIntervalSec();
  if (!(raw >= SHOT_MIN && raw <= SHOT_MAX)) {
    toast('Screenshot interval must be between 1 second and 1 day.');
    const unit = +$('#shotUnit').value; $('#shotInt').value = Math.max(1, Math.round(sec / unit));
  }
  localStorage.setItem('shotIntervalSec', shotIntervalSec());
  renderGrid(true);
};
$('#gridMode').onchange = () => { showShotInterval(); renderGrid(true); };
window.addEventListener('state', showShotInterval);
$('#gridPage').onchange = () => { gridPage = 0; renderGrid(); };
$('#tileSize').onchange = () => renderGrid(true);
$('#gridPrev').onclick = () => { gridPage = Math.max(0, gridPage - 1); renderGrid(); };
$('#gridNext').onclick = () => { gridPage++; renderGrid(); };
window.addEventListener('page', (e) => { if (e.detail === 'screens') renderGrid(true); else stopGrid(); });
window.addEventListener('state', () => renderGrid());
window.addEventListener('selection', () => renderGrid());
