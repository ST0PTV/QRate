// Formular „Sicherung einspielen“: beim Gründen und unter Haushalt. Ergebnis ist immer ein neuer Haushalt.
import * as api from '../core/api.js';
import { readBackup, restoreBackup } from '../core/restore.js';
import { store } from '../core/store.js';
import { esc, toast } from '../core/ui.js';

export function restoreHtml(displayName = '') {
  return `<form class="card stack" data-form="restore">
    <h2>Sicherung einspielen</h2>
    <p class="muted small">Aus einer QRate-Sicherung (ZIP mit Fotos oder sicherung.json) entsteht ein neuer Haushalt.
      Du wirst Admin. Mitglieder lädst du danach neu ein.</p>
    <label class="field"><span>Sicherungsdatei</span>
      <input class="input" id="restoreFile" type="file" required accept=".zip,.json,application/zip,application/json"></label>
    <label class="field"><span>Name des Haushalts</span>
      <input class="input" id="restoreName" maxlength="80" placeholder="leer = Name aus der Sicherung"></label>
    <label class="field"><span>Dein Name im Haushalt</span>
      <input class="input" id="restoreMe" maxlength="40" required autocomplete="given-name" value="${esc(displayName)}"></label>
    <button class="btn" type="submit">Einspielen</button>
  </form>`;
}

export async function restoreForm(f, ctx) {
  const file = f.querySelector('#restoreFile').files[0];
  if (!file) { toast('Bitte eine Sicherungsdatei wählen'); return; }
  const btn = f.querySelector('button[type=submit]');
  const label = btn.textContent;
  toast('Sicherung wird gelesen …');
  const read = await readBackup(file);
  const name = f.querySelector('#restoreName').value.trim() || String(read.backup.household ?? '').trim() || 'Haushalt';
  try {
    const r = await restoreBackup(api, read, name.slice(0, 80), f.querySelector('#restoreMe').value.trim(),
      (i, n) => { btn.textContent = `Fotos ${i} von ${n} …`; });
    store.setHousehold(r.householdId);
    store.clearCache();
    const notes = [];
    if (r.photos) notes.push(`${r.photos} ${r.photos === 1 ? 'Foto' : 'Fotos'}`);
    if (r.missing) notes.push(`${r.missing} ${r.missing === 1 ? 'Foto fehlt' : 'Fotos fehlen'}`);
    if (r.skippedLabels) notes.push(`${r.skippedLabels} ${r.skippedLabels === 1 ? 'Etikett ist' : 'Etiketten sind'} schon vergeben`);
    toast(`Eingespielt${notes.length ? ': ' + notes.join(', ') : ''}`, r.missing || r.skippedLabels ? 'error' : '');
  } finally {
    btn.textContent = label;
  }
  await ctx.reloadSession();
}
