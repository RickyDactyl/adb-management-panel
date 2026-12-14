// Where the app runs from: source checkout or standalone .exe (Node single executable application).
// Handles config.json, embedded web files, and bundled adb/scrcpy-server.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

let sea = null;
try { const s = require('node:sea'); if (s.isSea()) sea = s; } catch {}
const IS_EXE = !!sea;

// App folder: next to the .exe, or the repo root when run from source.
const APP_DIR = process.env.APP_DIR || (IS_EXE ? path.dirname(process.execPath) : path.join(__dirname, '..'));

// Optional config.json next to the app. Env vars win.
let fileCfg = {};
try { fileCfg = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'config.json'), 'utf8')); } catch {}
const config = {
  port: +(process.env.PORT || fileCfg.port || 8420),
  host: process.env.HOST || fileCfg.host || '127.0.0.1',
  token: process.env.TOKEN || fileCfg.token || '',
  dataDir: process.env.DATA_DIR || fileCfg.dataDir || path.join(APP_DIR, 'data'),
  adb: process.env.ADB || fileCfg.adb || '',
  tlsCert: process.env.TLS_CERT || fileCfg.tlsCert || '',
  tlsKey: process.env.TLS_KEY || fileCfg.tlsKey || '',
  openBrowser: process.env.OPEN_BROWSER ? process.env.OPEN_BROWSER === '1' : fileCfg.openBrowser ?? IS_EXE,
};

function getAsset(name) {
  if (sea) { try { return Buffer.from(sea.getAsset(name)); } catch { return null; } }
  try { return fs.readFileSync(path.join(APP_DIR, name)); } catch { return null; }
}

// Bundled tools are unpacked once into data/bin. Rewritten when the .exe carries a different build.
const BIN_DIR = path.join(config.dataDir, 'bin');
function extractTool(name) {
  if (!sea) return null;
  const buf = getAsset('bin/' + name);
  if (!buf) return null;
  const dest = path.join(BIN_DIR, name);
  try { if (fs.statSync(dest).size === buf.length) return dest; } catch {}
  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.writeFileSync(dest, buf);
  return dest;
}

function onPath(cmd) {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split(/\r?\n/)[0].trim() || null;
  } catch { return null; }
}

// Prefer an adb already installed, so we don't fight the user's own adb server over versions.
function resolveAdb() {
  if (config.adb) return config.adb;
  const sys = onPath('adb');
  if (sys) return sys;
  if (process.platform === 'win32') { extractTool('AdbWinApi.dll'); extractTool('AdbWinUsbApi.dll'); }
  return extractTool(process.platform === 'win32' ? 'adb.exe' : 'adb') || 'adb';
}

function bundledScrcpy() {
  const jar = extractTool('scrcpy-server');
  const ver = getAsset('bin/scrcpy-version.txt');
  return jar && ver ? { jar, version: ver.toString().trim(), exe: '' } : null;
}

module.exports = { IS_EXE, APP_DIR, config, getAsset, resolveAdb, bundledScrcpy, onPath };
