// Read package name and version from an APK without aapt: zip + binary XML.
const zlib = require('zlib');

function zipEntry(buf, name) {
  let e = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('not a zip');
  let p = buf.readUInt32LE(e + 16);
  const count = buf.readUInt16LE(e + 10);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    if (buf.toString('utf8', p + 46, p + 46 + nlen) === name) {
      const start = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
      const raw = buf.subarray(start, start + csize);
      return method === 0 ? raw : zlib.inflateRawSync(raw);
    }
    p += 46 + nlen + elen + clen;
  }
  throw new Error(`${name} not found`);
}

function parseManifest(x) {
  const strings = [], resIds = [];
  let p = x.readUInt16LE(2);
  while (p + 8 <= x.length) {
    const type = x.readUInt16LE(p), hsize = x.readUInt16LE(p + 2), size = x.readUInt32LE(p + 4);
    if (!size) break;
    if (type === 0x0001) {
      const count = x.readUInt32LE(p + 8), flags = x.readUInt32LE(p + 16), sStart = x.readUInt32LE(p + 20);
      const utf8 = flags & 0x100;
      for (let i = 0; i < count; i++) {
        let s = p + sStart + x.readUInt32LE(p + hsize + i * 4);
        if (utf8) {
          s += x[s] & 0x80 ? 2 : 1;
          let len = x[s];
          if (len & 0x80) { len = ((len & 0x7f) << 8) | x[s + 1]; s += 2; } else s += 1;
          strings.push(x.toString('utf8', s, s + len));
        } else {
          let len = x.readUInt16LE(s); s += 2;
          if (len & 0x8000) { len = ((len & 0x7fff) << 16) | x.readUInt16LE(s); s += 2; }
          strings.push(x.toString('utf16le', s, s + len * 2));
        }
      }
    } else if (type === 0x0180) {
      for (let i = 0; i < (size - 8) / 4; i++) resIds.push(x.readUInt32LE(p + 8 + i * 4));
    } else if (type === 0x0102 && strings[x.readUInt32LE(p + 20)] === 'manifest') {
      const aStart = x.readUInt16LE(p + 24), aSize = x.readUInt16LE(p + 26), n = x.readUInt16LE(p + 28);
      const out = {};
      for (let i = 0; i < n; i++) {
        const a = p + 16 + aStart + i * aSize;
        const ni = x.readUInt32LE(a + 4), raw = x.readUInt32LE(a + 8), dtype = x[a + 15], val = x.readUInt32LE(a + 16);
        const name = strings[ni], rid = resIds[ni];
        const v = raw !== 0xffffffff ? strings[raw] : dtype === 3 ? strings[val] : val;
        if (rid === 0x0101021b || name === 'versionCode') out.versionCode = v;
        else if (rid === 0x0101021c || name === 'versionName') out.versionName = String(v);
        else if (name === 'package') out.pkg = v;
      }
      return out;
    }
    p += size;
  }
  return {};
}

function apkInfo(buf) {
  try { return parseManifest(zipEntry(buf, 'AndroidManifest.xml')); } catch (e) { return { error: e.message }; }
}

module.exports = { apkInfo };
