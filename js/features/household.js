// Haushalt: Mitglieder, Einladungen, Bestätigen und Entfernen, Darstellung, Haushalt wechseln, Abmelden.
import { CONFIG } from '../core/config.js';
import { members, createInvite, setMemberStatus, setMemberRole, leaveHousehold, renameHousehold, auth, borrowers, deleteBorrower, exportHousehold, householdStorage, downloadFile } from '../core/api.js';
import { backupJson, backupZip } from '../core/backup.js';
import { restoreHtml, restoreForm } from './restore.js';
import { inviteUrl } from '../core/code.js';
import { store } from '../core/store.js';
import { esc, qrSvg, toast, copyText, fmtTime, applyTheme, downloadBlob, shareInstead, shareFile } from '../core/ui.js';

let invite = null;      // { token, expires_at }
let armed = null;       // Mitglied, dessen Entfernen auf Bestätigung wartet
let renaming = false;
let armedPerson = null; // Person, deren Löschen auf Bestätigung wartet
let ready = null;       // fertige Sicherung (File), die auf dem iPhone noch über das Teilen-Menü gespeichert wird
let armedLeave = false; // Austreten wartet auf Bestätigung
let restoring = false;   // Formular „Sicherung einspielen“ offen

const ROLE = { admin: 'Admin', member: 'Mitglied', guest: 'Gast' };
const THEMES = [['system', 'System'], ['dark', 'Dunkel'], ['light', 'Hell']];
// Datum für Dateinamen, lokal (nicht UTC)
const today = () => new Date().toLocaleDateString('sv-SE');

export default {
  id: 'household',
  tab: 'house',
  async render(ctx) {
    const { app } = ctx;
    const hhName = app.membership.households?.name ?? 'Haushalt';
    ctx.setTitle(hhName, `${ROLE[app.membership.role]} · ${app.membership.display_name}`);
    const [list, people, space] = await Promise.all([members(app.household), borrowers(app.household).catch(() => []),
      householdStorage(app.household).catch(() => null)]);
    const pending = list.filter(m => m.status === 'pending');
    const active = list.filter(m => m.status === 'active');
    const others = app.memberships.filter(m => m.status === 'active' && m.household_id !== app.household);
    const url = invite ? inviteUrl(CONFIG.APP_URL, invite.token) : '';

    const row = m => `<div class="member">
      <span class="avatar">${esc(m.display_name.slice(0, 1).toUpperCase())}</span>
      <div class="grow"><strong>${esc(m.display_name)}</strong>${m.user_id === app.user.id ? ' <span class="pill">du</span>' : ''}
        <div class="muted small">${m.status === 'pending' ? 'wartet auf Bestätigung' : ROLE[m.role]}</div></div>
      ${app.isAdmin && m.status === 'pending' ? `<button class="btn small primary" data-act="approve" data-id="${m.id}">Bestätigen</button>` : ''}
      ${app.isAdmin && m.status === 'active' && m.user_id !== app.user.id
        ? `<button class="btn small ghost" data-act="role" data-id="${m.id}" data-v="${m.role === 'admin' ? 'member' : 'admin'}">${m.role === 'admin' ? 'Admin entziehen' : 'Zum Admin'}</button>` : ''}
      ${app.isAdmin && m.user_id !== app.user.id
        ? `<button class="btn small ghost${armed === m.id ? ' danger' : ''}" data-act="remove" data-id="${m.id}">${armed === m.id ? 'Wirklich?' : (m.status === 'pending' ? 'Ablehnen' : 'Entfernen')}</button>` : ''}
    </div>`;

    return `
      ${pending.length && app.isAdmin ? `<section class="card"><h3 class="card-title">Anfragen</h3>${pending.map(row).join('')}</section>` : ''}
      <section class="card"><h3 class="card-title">Mitglieder</h3>${active.map(row).join('')}</section>
      ${app.isAdmin ? `<section class="card stack">
        <h3>Mitglied einladen</h3>
        ${invite ? `<div class="invite">
            <div class="invite-qr">${qrSvg(url)}</div>
            <p class="mono center">${esc(invite.token)}</p>
            <p class="muted small center">Gilt einmal, bis ${fmtTime(invite.expires_at)}. Danach bestätigst du das neue Mitglied hier.</p>
            <div class="btn-row center"><button class="btn" data-act="copy" data-url="${esc(url)}">Link kopieren</button>
            <button class="btn ghost" data-act="dropInvite">Schließen</button></div></div>`
          : `<p class="muted small">Das neue Mitglied scannt den Code mit dem eigenen Handy oder öffnet den Link.</p>
            <button class="btn primary" data-act="invite">Einladung erzeugen</button>`}
      </section>` : ''}
      ${people.length ? `<section class="card">
        <h3 class="card-title">Personen zum Ausleihen</h3>
        <p class="muted small">Nur Name und Telefon, sichtbar für Mitglieder dieses Haushalts. Beim Löschen bleibt der Ausleih-Verlauf ohne Namen.</p>
        ${people.map(p => `<div class="member"><span class="avatar">${esc(p.name.slice(0, 1).toUpperCase())}</span>
          <div class="grow"><strong>${esc(p.name)}</strong>${p.phone ? `<div class="muted small">${esc(p.phone)}</div>` : ''}</div>
          <button class="btn small ghost${armedPerson === p.id ? ' danger' : ''}" data-act="deletePerson" data-id="${p.id}">${armedPerson === p.id ? 'Wirklich löschen?' : 'Löschen'}</button>
        </div>`).join('')}
      </section>` : ''}
      ${space ? storageCard(space) : ''}
      <section class="card stack">
        <h3>Sicherung</h3>
        <p class="muted small">Alle Dinge, Gegenstände, Kaufdaten, Etiketten, Ausleihen und der Verlauf.
          Die ZIP-Datei enthält zusätzlich alle Fotos und Belege sowie eine Inventarliste für Tabellenprogramme.</p>
        ${space?.used_bytes > 100 * 1048576 ? `<p class="note">Viele Fotos (${mb(space.used_bytes)} MB): Die ZIP-Datei lieber am Computer erstellen, auf dem Handy reicht der Speicher sonst womöglich nicht.</p>` : ''}
        ${ready ? `<div class="stack" role="status">
            <p class="small"><strong>Sicherung bereit:</strong> ${esc(ready.name)} (${ready.size < 1048576 ? 'unter 1' : mb(ready.size)} MB)</p>
            <button class="btn primary" data-act="saveReady">Sicherung speichern</button>
            <p class="muted small">Im Teilen-Menü „In Dateien sichern“ wählen und einen Ordner aussuchen.</p>
            <button class="btn ghost" data-act="dropReady">Verwerfen</button></div>`
          : `<button class="btn" data-act="backupZip">Mit Fotos herunterladen (ZIP)</button>
        <button class="btn ghost" data-act="backup">Nur Daten (JSON)</button>`}
        ${restoring ? '' : '<button class="link-btn" data-act="toggleRestore">Sicherung als neuen Haushalt einspielen</button>'}
      </section>
      ${restoring ? restoreHtml(app.membership.display_name) : ''}
      <section class="card stack">
        <h3>Darstellung</h3>
        <div class="seg seg-wide" role="group" aria-label="Darstellung">
          ${THEMES.map(([v, label]) => `<button type="button" data-act="theme" data-v="${v}" aria-pressed="${store.theme() === v}">${label}</button>`).join('')}
        </div>
        <p class="muted small">Gilt nur auf diesem Gerät. „System“ folgt der Einstellung des Handys.</p>
      </section>
      <section class="card stack">
        <h3>Einstellungen</h3>
        ${renaming ? `<form class="stack" data-form="rename"><label class="field"><span>Name des Haushalts</span>
            <input class="input" id="hhName" maxlength="80" required value="${esc(hhName)}"></label>
            <div class="btn-row"><button class="btn primary" type="submit">Speichern</button><button class="btn ghost" type="button" data-act="toggleRename">Abbrechen</button></div></form>`
          : (app.isAdmin ? '<button class="btn" data-act="toggleRename">Haushalt umbenennen</button>' : '')}
        ${others.map(m => `<button class="btn" data-act="switch" data-id="${m.household_id}">Wechseln zu „${esc(m.households?.name)}“</button>`).join('')}
        <button class="btn ghost${armedLeave ? ' danger' : ''}" data-act="leave">${armedLeave ? 'Wirklich austreten?' : 'Haushalt verlassen'}</button>
        ${armedLeave ? '<p class="muted small">Du siehst danach nichts mehr aus diesem Haushalt. Zurück geht es nur mit einer neuen Einladung.</p>' : ''}
        <button class="btn ghost" data-act="signOut">Abmelden</button>
        <p class="muted small">Angemeldet mit ${esc(app.user.email)}</p>
      </section>`;
  },
  actions: {
    async deletePerson(el, ctx) {
      if (armedPerson !== el.dataset.id) { armedPerson = el.dataset.id; await ctx.rerender(); return; }
      armedPerson = null;
      await deleteBorrower(el.dataset.id);
      toast('Person gelöscht');
      await ctx.rerender();
    },
    async invite(_, ctx) {
      invite = await createInvite(ctx.app.household);
      await ctx.rerender();
    },
    dropInvite(_, ctx) { invite = null; ctx.rerender(); },
    async copy(el) {
      toast((await copyText(el.dataset.url)) ? 'Link kopiert' : 'Kopieren nicht möglich, bitte den Code abschreiben');
    },
    async role(el, ctx) {
      await setMemberRole(el.dataset.id, el.dataset.v);
      toast(el.dataset.v === 'admin' ? 'Ist jetzt Admin' : 'Ist jetzt Mitglied');
      await refreshNames(ctx);
    },
    async leave(_, ctx) {
      if (!armedLeave) { armedLeave = true; await ctx.rerender(); return; }
      armedLeave = false;
      ready = null;
      await leaveHousehold(ctx.app.household);
      store.setHousehold(null);
      store.clearCache();
      toast('Haushalt verlassen');
      await ctx.reloadSession();
    },
    async approve(el, ctx) {
      await setMemberStatus(el.dataset.id, 'approve');
      await refreshNames(ctx);
      toast('Mitglied bestätigt');
    },
    async remove(el, ctx) {
      if (armed !== el.dataset.id) { armed = el.dataset.id; await ctx.rerender(); return; }
      armed = null;
      await setMemberStatus(el.dataset.id, 'remove');
      await refreshNames(ctx);
    },
    async backup(_, ctx) {
      const data = await exportHousehold(ctx.app.household);
      const file = new File([backupJson(data, ctx.app.membership.households?.name)], `qrate-sicherung-${today()}.json`, { type: 'application/json' });
      const n = data.boxes.length + data.items.length;
      await deliver(file, ctx, `Sicherung erstellt: ${n} Einträge`);
    },
    async backupZip(el, ctx) {
      toast('Sicherung wird erstellt …');
      const label = el.textContent;
      const lock = await wakeLock();
      try {
        const data = await exportHousehold(ctx.app.household);
        const { blob, photos, missing } = await backupZip(data, ctx.app.membership.households?.name, downloadFile, (i, n) => {
          el.textContent = `Fotos ${i} von ${n} …`;
        });
        const file = new File([blob], `qrate-sicherung-${today()}.zip`, { type: 'application/zip' });
        await deliver(file, ctx, missing ? `Sicherung erstellt, ${missing} ${missing === 1 ? 'Foto fehlt' : 'Fotos fehlen'} (siehe fehlende-fotos.txt)`
          : `Sicherung erstellt: ${data.boxes.length + data.items.length} Einträge, ${photos} ${photos === 1 ? 'Foto' : 'Fotos'}`, missing ? 'error' : '');
      } finally {
        el.textContent = label;
        lock?.release().catch(() => {});
      }
    },
    // Kein await vor shareFile: Safari erlaubt das Teilen-Menü nur direkt nach dem Tipp
    async saveReady(_, ctx) {
      if (!ready) return;
      if (!(await shareFile(ready))) return; // abgebrochen: Datei bleibt bereit
      ready = null;
      toast('Sicherung gespeichert');
      await ctx.rerender();
    },
    dropReady(_, ctx) { ready = null; ctx.rerender(); },
    toggleRestore(_, ctx) { restoring = !restoring; ctx.rerender(); },
    toggleRename(_, ctx) { renaming = !renaming; ctx.rerender(); },
    theme(el, ctx) {
      store.setTheme(el.dataset.v);
      applyTheme(el.dataset.v);
      ctx.rerender();
    },
    switch: (el, ctx) => { ready = null; return ctx.switchHousehold(el.dataset.id); },
    async signOut() {
      ready = null;
      // Darstellung gehört zum Gerät, nicht zur Anmeldung: bleibt erhalten
      const theme = store.theme();
      store.clearAll();
      store.setTheme(theme);
      await auth.signOut();
    }
  },
  forms: {
    async restore(f, ctx) { await restoreForm(f, ctx); restoring = false; },
    async rename(f, ctx) {
      await renameHousehold(ctx.app.household, f.querySelector('#hhName').value.trim());
      renaming = false;
      await ctx.reloadSession();
    }
  }
};

// Fertige Sicherung ausliefern: normal als Download, als iPhone-Web-App über einen eigenen Knopf zum Teilen.
// Nach dem Erstellen ist die Tipp-Erlaubnis verbraucht, darum ein zweiter Tipp auf „Sicherung speichern“.
async function deliver(file, ctx, msg, kind = '') {
  if (shareInstead(file)) {
    ready = file;
    await ctx.rerender();
    toast(msg + '. Jetzt auf „Sicherung speichern“ tippen.', kind);
    return;
  }
  downloadBlob(file.name, file);
  toast(msg, kind);
}

// Bildschirm während der ZIP-Sicherung wach halten: Gesperrt bricht iOS die Downloads ab.
// Ohne Unterstützung (ältere Browser) einfach weiter.
async function wakeLock() {
  try { return await navigator.wakeLock?.request('screen'); } catch { return null; }
}

async function refreshNames(ctx) {
  const list = await members(ctx.app.household);
  ctx.app.names = new Map(list.map(m => [m.user_id, m.display_name]));
  await ctx.rerender();
}

// Fotospeicher: belegt von erlaubt, ab 80 % ein Hinweis
const mb = b => (b / 1048576).toLocaleString('de-DE', { maximumFractionDigits: b < 10485760 ? 1 : 0 });
function storageCard(s) {
  const share = Math.max(s.used_bytes / s.limit_bytes, s.files / s.limit_files);
  const pct = Math.min(100, Math.round(share * 100));
  return `<section class="card stack">
    <h3>Fotospeicher</h3>
    <div class="meter${share >= 0.8 ? ' warn' : ''}" role="meter" aria-label="Fotospeicher belegt" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div>
    <p class="muted small">${s.used_bytes > 0 && s.used_bytes < 1048576 ? 'Unter 1' : mb(s.used_bytes)} von ${mb(s.limit_bytes)} MB belegt, ${s.files} von ${s.limit_files} Fotos.</p>
    ${share >= 0.8 ? `<p class="small">${share >= 1 ? 'Voll: Neue Fotos gehen erst, wenn alte gelöscht sind.' : 'Fast voll. Alte Fotos löschen schafft Platz.'}</p>` : ''}
  </section>`;
}
