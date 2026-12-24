// Kleiner ZIP-Schreiber ohne Kompression („stored“). Fotos sind schon komprimiert, Packen lohnt sich nicht.
// Ergebnis ist ein Blob aus Teilen. Bilder bleiben als Blob drin; ihre Bytes werden nur kurz für die Prüfsumme gelesen.
// Grenzen: höchstens 65535 Dateien und 4 GB (kein ZIP64), das reicht für eine Haushaltssicherung.
// Darüber bricht makeZip mit zip_too_many / zip_too_big ab, statt eine kaputte Datei zu liefern.

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

// Datum und Uhrzeit im DOS-Format
function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  };
}

// Dateiname im ZIP: nur relative Pfade mit „/“, ohne „..“, „.“, leere Teile und Steuerzeichen.
// Schützt beim Entpacken davor, dass eine Datei außerhalb des Zielordners landet.
export function safeName(name) {
  const parts = String(name).replace(/[\u0000-\u001f\u007f]/g, '').replaceAll('\\', '/').split('/')
    .map(p => p.trim()).filter(p => p && p !== '.' && p !== '..');
  if (!parts.length) throw new Error('bad_request');
  return parts.join('/');
}

const MAX_FILES = 0xFFFF;
const MAX_BYTES = 0xFFFFFFFF;

// files: [{ name, data }] mit data als Blob, Uint8Array oder Text
export async function makeZip(files, now = new Date()) {
  if (files.length > MAX_FILES) throw new Error('zip_too_many');
  const enc = new TextEncoder();
  const { time, date } = dosTime(now);
  const parts = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const bytes = typeof f.data === 'string' ? enc.encode(f.data)
      : f.data instanceof Uint8Array ? f.data : new Uint8Array(await f.data.arrayBuffer());
    const name = enc.encode(safeName(f.name));
    const crc = crc32(bytes);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034B50, true);
    local.setUint16(4, 20, true);       // benötigte Version
    local.setUint16(6, 0x0800, true);   // Namen in UTF-8
    local.setUint16(8, 0, true);        // ohne Kompression
    local.setUint16(10, time, true);
    local.setUint16(12, date, true);
    local.setUint32(14, crc, true);
    local.setUint32(18, bytes.length, true);
    local.setUint32(22, bytes.length, true);
    local.setUint16(26, name.length, true);
    local.setUint16(28, 0, true);
    parts.push(local, name, f.data instanceof Blob ? f.data : bytes);

    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014B50, true);
    c.setUint16(4, 20, true);
    c.setUint16(6, 20, true);
    c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true);
    c.setUint16(12, time, true);
    c.setUint16(14, date, true);
    c.setUint32(16, crc, true);
    c.setUint32(20, bytes.length, true);
    c.setUint32(24, bytes.length, true);
    c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(c, name);
    offset += 30 + name.length + bytes.length;
    if (offset > MAX_BYTES) throw new Error('zip_too_big');
  }
  const size = central.reduce((s, x) => s + x.byteLength, 0);
  if (offset + size > MAX_BYTES) throw new Error('zip_too_big');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054B50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// ZIP lesen, nur ungepackte Einträge („stored“, wie makeZip sie schreibt). Ergebnis: Map Name → Blob.
// Namen laufen durch safeName; gepackte Einträge (z. B. vom Mac neu gepackt) ergeben zip_unsupported.
// Beschädigte Einträge (falsche Prüfsumme) fehlen im Ergebnis, ein kaputtes Verzeichnis ergibt bad_backup.
export async function readZip(blob) {
  try {
    return await readEntries(blob);
  } catch (e) {
    if (e instanceof RangeError) throw new Error('bad_backup'); // Angaben zeigen hinter das Ende der Datei
    throw e;
  }
}

async function readEntries(blob) {
  const tail = new DataView(await blob.slice(Math.max(0, blob.size - 65557)).arrayBuffer());
  let end = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054B50) { end = i; break; }
  if (end < 0) throw new Error('bad_backup');
  const count = tail.getUint16(end + 10, true);
  const size = tail.getUint32(end + 12, true);
  const start = tail.getUint32(end + 16, true);
  const dir = new DataView(await blob.slice(start, start + size).arrayBuffer());
  const dec = new TextDecoder();
  const out = new Map();
  for (let i = 0, p = 0; i < count; i++) {
    if (dir.getUint32(p, true) !== 0x02014B50) throw new Error('bad_backup');
    const method = dir.getUint16(p + 10, true);
    const crc = dir.getUint32(p + 16, true);
    const len = dir.getUint32(p + 20, true);
    const nameLen = dir.getUint16(p + 28, true);
    const extra = dir.getUint16(p + 30, true) + dir.getUint16(p + 32, true);
    const at = dir.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLen));
    p += 46 + nameLen + extra;
    if (name.endsWith('/')) continue; // Ordner
    if (method !== 0) throw new Error('zip_unsupported');
    const local = new DataView(await blob.slice(at, at + 30).arrayBuffer());
    const data = at + 30 + local.getUint16(26, true) + local.getUint16(28, true);
    const part = blob.slice(data, data + len);
    if (part.size === len && crc32(new Uint8Array(await part.arrayBuffer())) === crc) out.set(safeName(name), part);
  }
  return out;
}
