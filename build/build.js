// Builds the standalone Windows .exe (Node single executable application).
// Usage: node build/build.js [--tools <dir with adb.exe, AdbWinApi.dll, AdbWinUsbApi.dll, scrcpy-server>] [--scrcpy-version 3.1] [--bundle-only]
// Needs Node 22+ for the .exe step. --bundle-only works on any Node 18+.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const tools = opt('--tools');
const scrcpyVersion = opt('--scrcpy-version');
const EXE_NAME = 'ADB-Management-Panel.exe';

fs.rmSync(DIST, { recursive: true, force: true });
fs.mkdirSync(DIST, { recursive: true });

// 1. bundle all server code into one CommonJS file
require('esbuild').buildSync({
  entryPoints: [path.join(ROOT, 'server.js')],
  bundle: true, platform: 'node', target: 'node22', format: 'cjs',
  outfile: path.join(DIST, 'bundle.js'), logLevel: 'warning',
});
console.log('bundled dist/bundle.js');
if (args.includes('--bundle-only')) process.exit(0);

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 21 || (major === 21 && minor < 7)) { console.error(`Node ${process.version} cannot embed assets. Use Node 22+.`); process.exit(1); }

// 2. files embedded in the .exe
const assets = {};
for (const f of fs.readdirSync(path.join(ROOT, 'public'))) assets[`public/${f}`] = path.join(ROOT, 'public', f);
if (tools) {
  for (const f of ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll', 'scrcpy-server']) {
    const p = path.join(tools, f);
    if (!fs.existsSync(p)) { console.error('missing ' + p); process.exit(1); }
    assets[`bin/${f}`] = p;
  }
  if (!scrcpyVersion) { console.error('--scrcpy-version is required with --tools'); process.exit(1); }
  fs.writeFileSync(path.join(DIST, 'scrcpy-version.txt'), scrcpyVersion);
  assets['bin/scrcpy-version.txt'] = path.join(DIST, 'scrcpy-version.txt');
}

// 3. SEA blob
const cfg = path.join(DIST, 'sea-config.json');
fs.writeFileSync(cfg, JSON.stringify({
  main: path.join(DIST, 'bundle.js'), output: path.join(DIST, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true, useCodeCache: false, useSnapshot: false, assets,
}, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', cfg], { stdio: 'inherit' });

// 4. copy node.exe, strip its signature, inject the blob
const exe = path.join(DIST, EXE_NAME);
fs.copyFileSync(process.execPath, exe);
try { execFileSync('signtool', ['remove', '/s', exe], { stdio: 'ignore' }); console.log('removed node.exe signature'); }
catch { console.log('signtool not found; continuing (postject may warn about the signature)'); }
execFileSync(process.execPath, [require.resolve('postject/dist/cli.js'), exe, 'NODE_SEA_BLOB', path.join(DIST, 'sea-prep.blob'),
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'], { stdio: 'inherit' });

const mb = (fs.statSync(exe).size / 1048576).toFixed(1);
console.log(`built dist/${EXE_NAME} (${mb} MB)${tools ? ' with adb and scrcpy-server ' + scrcpyVersion : ' without bundled tools'}`);
