// Alerts: Discord / Slack / generic webhooks and SMTP email
const net = require('net');
const tls = require('tls');
const os = require('os');
const { data, log } = require('./core');

const lastSent = new Map(); // `${type}:${key}` -> t

async function postWebhook(h, title, text, payload) {
  const body = h.type === 'discord' ? { content: `**${title}**\n${text}` }
    : h.type === 'slack' ? { text: `*${title}*\n${text}` }
    : payload;
  const r = await fetch(h.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`webhook ${r.status}`);
}

// Minimal SMTP client: implicit TLS (465) or STARTTLS (587/25), AUTH LOGIN.
function sendMail(cfg, subject, text) {
  return new Promise((resolve, reject) => {
    let sock = cfg.secure ? tls.connect(+cfg.port, cfg.host, { servername: cfg.host }) : net.connect(+cfg.port, cfg.host);
    let buf = '', waiter = null;
    const timer = setTimeout(() => { fail(new Error('smtp timeout')); }, 20000);
    const fail = (e) => { clearTimeout(timer); try { sock.destroy(); } catch {} reject(e); };
    const attach = (s) => {
      s.setEncoding('utf8');
      s.on('data', (d) => {
        buf += d;
        const m = buf.match(/(?:^|\r\n)(\d{3}) [^\r\n]*\r\n$/);
        if (m && waiter) { const w = waiter; waiter = null; const resp = buf; buf = ''; w(+m[1], resp); }
      });
      s.on('error', fail);
    };
    attach(sock);
    const expect = (codes) => new Promise((res, rej) => { waiter = (code, resp) => codes.includes(code) ? res(resp) : rej(new Error(`smtp ${code}: ${resp.trim()}`)); });
    const cmd = (line, codes) => { const p = expect(codes); sock.write(line + '\r\n'); return p; };
    (async () => {
      await expect([220]);
      let ehlo = await cmd(`EHLO ${os.hostname()}`, [250]);
      if (!cfg.secure && /STARTTLS/i.test(ehlo)) {
        await cmd('STARTTLS', [220]);
        sock.removeAllListeners('data');
        sock = tls.connect({ socket: sock, servername: cfg.host });
        attach(sock);
        await new Promise((r) => sock.once('secureConnect', r));
        ehlo = await cmd(`EHLO ${os.hostname()}`, [250]);
      }
      if (cfg.user) {
        await cmd('AUTH LOGIN', [334]);
        await cmd(Buffer.from(cfg.user).toString('base64'), [334]);
        await cmd(Buffer.from(cfg.pass || '').toString('base64'), [235]);
      }
      const to = String(cfg.to).split(/[,;\s]+/).filter(Boolean);
      await cmd(`MAIL FROM:<${cfg.from}>`, [250]);
      for (const t of to) await cmd(`RCPT TO:<${t}>`, [250, 251]);
      await cmd('DATA', [354]);
      const msg = [
        `From: ${cfg.from}`, `To: ${to.join(', ')}`, `Subject: ${subject}`, `Date: ${new Date().toUTCString()}`,
        'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', ...text.split(/\r?\n/).map((l) => (l.startsWith('.') ? '.' + l : l)),
      ].join('\r\n');
      await cmd(msg + '\r\n.', [250]);
      sock.write('QUIT\r\n');
      clearTimeout(timer); sock.end(); resolve();
    })().catch(fail);
  });
}

/** type: drop|recovered|overheat|crash|storage|battery|test */
async function alert(type, key, message, { force = false } = {}) {
  const a = data.settings.alerts;
  if (!force && !a.events[type]) return;
  const id = `${type}:${key}`;
  if (!force && type !== 'recovered' && Date.now() - (lastSent.get(id) || 0) < a.cooldownMin * 60000) return;
  lastSent.set(id, Date.now());
  const dev = data.devices[key];
  const name = dev ? `${dev.name} (${key})` : key;
  const title = `[ADB Farm] ${type.toUpperCase()}: ${name}`;
  log(`Alert ${type}: ${name} ${message}`, type === 'recovered' ? 'info' : 'warn');
  const payload = { event: type, device: key, name: dev ? dev.name : null, message, t: Date.now() };
  const jobs = a.webhooks.filter((h) => h.url).map((h) => postWebhook(h, title, message, payload));
  if (a.email.enabled && a.email.host && a.email.to) jobs.push(sendMail(a.email, title, `${message}\n\nDevice: ${name}\nTime: ${new Date().toString()}`));
  const res = await Promise.allSettled(jobs);
  const errs = res.filter((r) => r.status === 'rejected').map((r) => r.reason.message);
  if (errs.length) log(`Alert delivery failed: ${errs.join('; ')}`, 'error');
  return { sent: jobs.length, errors: errs };
}

module.exports = { alert, sendMail };
