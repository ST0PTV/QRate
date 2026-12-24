// Sicherung wieder einspielen: sicherung.json (oder die ZIP mit Fotos) wird zu einem neuen Haushalt.
// Die Datenbank legt alles an (import_household, 0011_import.sql); Fotos und Belege lädt diese Datei danach hoch.
// api wird übergeben (Supabase oder Testumgebung), damit sich der Ablauf ohne Netz prüfen lässt.
import { readZip, safeName } from './zip.js';
import { SCHEMA_VERSION } from './backup.js';

const TABLES = ['labels', 'boxes', 'items', 'events', 'box_photos', 'item_photos', 'purchases', 'borrowers', 'lendings'];

const isZip = async file => {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  return head[0] === 0x50 && head[1] === 0x4B && head[2] === 3 && head[3] === 4;
};

// Datei lesen: { backup, files } mit files als Map Name → Blob (leer bei reiner JSON-Datei)
export async function readBackup(file) {
  let files = new Map();
  let text;
  if (await isZip(file)) {
    files = await readZip(file);
    const json = files.get('sicherung.json');
    if (!json) throw new Error('bad_backup');
    text = await json.text();
  } else {
    text = await file.text();
  }
  let backup;
  try { backup = JSON.parse(text); } catch { throw new Error('bad_backup'); }
  if (backup?.app !== 'qrate' || !Array.isArray(backup.data?.boxes)) throw new Error('bad_backup');
  if (backup.schemaVersion > SCHEMA_VERSION) throw new Error('backup_newer');
  // Vor dem Anlegen prüfen: Ein Fehler danach ließe einen halben Haushalt zurück
  const isRow = r => r !== null && typeof r === 'object';
  if (TABLES.some(t => backup.data[t] != null && !(Array.isArray(backup.data[t]) && backup.data[t].every(isRow)))) throw new Error('bad_backup');
  return { backup, files };
}

const typed = (blob, path) => new Blob([blob], { type: /\.png$/i.test(path) ? 'image/png' : 'image/jpeg' });

// Einspielen. Ergebnis: { householdId, photos, missing, skippedLabels }
export async function restoreBackup(api, { backup, files }, name, displayName, onProgress = () => {}) {
  const data = backup.data;
  const res = await api.importHousehold(data, name, displayName);
  const h = res.household_id;
  const fileOf = path => { try { return files.get('fotos/' + safeName(path)) ?? null; } catch { return null; } };
  const boxOfItem = new Map((data.items ?? []).map(i => [i.id, i.box_id]));
  const jobs = [
    ...(data.box_photos ?? []).map(p => ({ path: p.path, run: b => api.addPhoto(h, res.boxes[p.box_id], typed(b, p.path)), ok: res.boxes[p.box_id] })),
    ...(data.item_photos ?? []).map(p => ({ path: p.path, ok: res.items[p.item_id],
      run: b => api.setItemPhoto(h, res.boxes[boxOfItem.get(p.item_id)], res.items[p.item_id], typed(b, p.path), p.cutout) })),
    ...(data.purchases ?? []).filter(p => p.receipt_path).map(p => ({ path: p.receipt_path, ok: res.purchases[p.id],
      run: async b => api.savePurchase(res.purchases[p.id], null, { receipt_path: await api.uploadReceipt(h, typed(b, p.receipt_path)) }) }))
  ].filter(j => j.ok);
  let photos = 0, missing = 0;
  for (const [i, j] of jobs.entries()) {
    const blob = files.size ? fileOf(j.path) : null;
    if (!blob) { missing++; continue; }
    try { await j.run(blob); photos++; } catch { missing++; }
    onProgress(i + 1, jobs.length);
  }
  // Ohne Fotos (reine JSON-Datei) zählt nichts als fehlend: es gab nichts mitzubringen
  return { householdId: h, photos, missing: files.size ? missing : 0, skippedLabels: res.skipped_labels ?? 0 };
}
