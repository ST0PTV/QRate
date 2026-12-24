// Haushalt: Mitglieder, Einladungen, Bestätigen und Entfernen, Darstellung, Haushalt wechseln, Abmelden.
import { CONFIG } from '../core/config.js';
import { members, createInvite, setMemberStatus, setMemberRole, leaveHousehold, renameHousehold, auth, borrowers, deleteBorrower, exportHousehold, householdStorage, downloadFile } from '../core/api.js';
import { backupJson, backupZip } from '../core/backup.js';
import { restoreHtml, restoreForm } from './restore.js';
import { inviteUrl } from '../core/code.js';
import { store } from '../core/store.js';
import { esc, icon, qrSvg, toast, copyText, fmtTime, applyTheme, downloadBlob, shareInstead, shareFile } from '../core/ui.js';

let invite = null;      // { token, expires_at }
let armed = null;       // Mitglied, dessen Entfernen auf Bestätigung wartet
let renaming = false;
let armedPerson = null; // Person, deren Löschen auf Bestätigung wartet
let ready = null;       // fertige Sicherung (File), die auf dem iPhone noch über das Teilen-Menü gespeichert wird
let armedLeave = false; // Austreten wartet auf Bestätigung
let restoring = false;   // Formular „Sicherung einspielen“ offen

const ROLE = { admin: 'Admin', member: 'Mitglied', guest: 'Gast' };
const THEMES = [['system', 'System'], ['dark', 'Dunkel'], ['light', 'Hell']];
let openMember = null;  // Mitglied, dessen Aktionen offen sind
let stateOf = null;     // Haushalt, zu dem der Zustand oben gehört

// Nach einem Wechsel nichts aus dem vorigen Haushalt zeigen (Einladung, fertige Sicherung, offene Rückfragen)
function resetFor(household) {
  if (stateOf === household) return;
  stateOf = household;
  invite = armed = armedPerson = openMember = ready = null;
  renaming = armedLeave = restoring = false;
}

// Bausteine der gruppierten Liste (Muster aus The Tracker)
const t = (title, sub = '') => `<span class="t"><b>${title}</b>${sub ? `<small>${sub}</small>` : ''}</span>`;
const badge = (k, name) => `<span class="cfg-badge k-${k}">${icon(name)}</span>`;
const chev = (open = false) => `<span class="cfg-chev">${icon(open ? 'down' : 'chevron')}</span>`;
// Datum für Dateinamen, lokal (nicht UTC)
const today = () => new Date().toLocaleDateString('sv-SE');

export default {
  id: 'household',
  tab: 'house',
  async render(ctx) {
    const { app } = ctx;
    resetFor(app.household);
    const hhName = app.membership.households?.name ?? 'Haushalt';
    ctx.setTitle(hhName, `${ROLE[app.membership.role]} · ${app.membership.display_name}`);
    const [list, people, space] = await Promise.all([members(app.household), borrowers(app.household).catch(() => []),
      householdStorage(app.household).catch(() => null)]);
    const pending = list.filter(m => m.status === 'pending');
    const active = list.filter(m => m.status === 'active');
    const others = app.memberships.filter(m => m.status === 'active' && m.household_id !== app.household);
    const url = invite ? inviteUrl(CONFIG.APP_URL, invite.token) : '';

    // Mitglied: Zeile mit Avatar; Admins öffnen bei anderen die Aktionen darunter (wartende sind immer offen)
    const member = m => {
      const self = m.user_id === app.user.id;
      const wait = m.status === 'pending';
      const can = app.isAdmin && !self;
      const open = can && (wait || openMember === m.id);
      const head = `<span class="cfg-badge avatar">${esc(m.display_name.slice(0, 1).toUpperCase())}</span>
        ${t(`${esc(m.display_name)}${self ? ' <span class="pill">du</span>' : ''}`, wait ? 'wartet auf Bestätigung' : ROLE[m.role])}`;
      const row = can && !wait
        ? `<button type="button" class="cfg-row has-b" data-act="memberMenu" data-id="${m.id}" aria-expanded="${open}">${head}<span class="cfg-val">${chev(open)}</span></button>`
        : `<div class="cfg-row has-b">${head}</div>`;
      if (!open) return row;
      const sub = (act, label, extra = '', danger = false) =>
        `<button type="button" class="cfg-row cfg-sub${danger ? ' danger' : ''}" data-act="${act}" data-id="${m.id}"${extra}>${t(danger ? `<span class="danger-text">${label}</span>` : label)}</button>`;
      return row + (wait ? sub('approve', 'Bestätigen') : sub('role', m.role === 'admin' ? 'Admin entziehen' : 'Zum Admin', ` data-v="${m.role === 'admin' ? 'member' : 'admin'}"`))
        + sub('remove', armed === m.id ? 'Wirklich?' : (wait ? 'Ablehnen' : 'Entfernen'), '', true);
    };

    return `
      <h3 class="cfg-sec">Mitglieder</h3>
      <div class="cfg-list">
        ${(app.isAdmin ? pending : []).map(member).join('')}${active.map(member).join('')}
        ${app.isAdmin && !invite ? `<button type="button" class="cfg-row has-b" data-act="invite">${badge('acc', 'plus')}${t('Einladung erzeugen')}<span class="cfg-val">${chev()}</span></button>` : ''}
        ${invite ? `<div class="cfg-pad invite">
            <div class="invite-qr">${qrSvg(url)}</div>
            <p class="mono center">${esc(invite.token)}</p>
            <p class="muted small center">Gilt einmal, bis ${fmtTime(invite.expires_at)}. Danach bestätigst du das neue Mitglied hier.</p>
            <div class="btn-row center"><button class="btn" data-act="copy" data-url="${esc(url)}">Link kopieren</button>
            <button class="btn ghost" data-act="dropInvite">Schließen</button></div></div>` : ''}
      </div>
      ${app.isAdmin ? '<p class="cfg-note">Das neue Mitglied scannt den Code mit dem eigenen Handy oder öffnet den Link.</p>' : ''}
      ${people.length ? `<h3 class="cfg-sec">Personen zum Ausleihen</h3>
      <div class="cfg-list">
        ${people.map(p => `<div class="cfg-row has-b"><span class="cfg-badge avatar">${esc(p.name.slice(0, 1).toUpperCase())}</span>
          ${t(esc(p.name), p.phone ? esc(p.phone) : '')}
          <button class="btn small ghost${armedPerson === p.id ? ' danger' : ''}" data-act="deletePerson" data-id="${p.id}">${armedPerson === p.id ? 'Wirklich löschen?' : 'Löschen'}</button></div>`).join('')}
      </div>
      <p class="cfg-note">Nur Name und Telefon, sichtbar für Mitglieder dieses Haushalts. Beim Löschen bleibt der Ausleih-Verlauf ohne Namen.</p>` : ''}
      <h3 class="cfg-sec">Fotos und Sicherung</h3>
      <div class="cfg-list">
        ${space ? storageRow(space) : ''}
        ${ready ? `<div class="cfg-row has-b" role="status">${badge('green', 'check')}${t('Sicherung bereit', `${esc(ready.name)} (${ready.size < 1048576 ? 'unter 1' : mb(ready.size)} MB)`)}</div>
          <button type="button" class="cfg-row cfg-action" data-act="saveReady">${t('Sicherung speichern')}</button>
          <button type="button" class="cfg-row cfg-action" data-act="dropReady">${t('Verwerfen')}</button>`
        : `<button type="button" class="cfg-row has-b" data-act="backupZip">${badge('green', 'download')}${t('<span class="lbl">Mit Fotos herunterladen (ZIP)</span>')}<span class="cfg-val">${chev()}</span></button>
          <button type="button" class="cfg-row has-b" data-act="backup">${badge('grey', 'receipt')}${t('Nur Daten (JSON)')}<span class="cfg-val">${chev()}</span></button>
          <button type="button" class="cfg-row has-b" data-act="toggleRestore" aria-expanded="${restoring}">${badge('orange', 'restore')}${t('Sicherung einspielen', 'als neuen Haushalt')}<span class="cfg-val">${chev(restoring)}</span></button>`}
      </div>
      <p class="cfg-note">${ready ? 'Im Teilen-Menü „In Dateien sichern“ wählen und einen Ordner aussuchen.'
        : 'Alle Dinge, Gegenstände, Kaufdaten, Etiketten, Ausleihen und der Verlauf. Die ZIP-Datei enthält zusätzlich alle Fotos und Belege sowie eine Inventarliste für Tabellenprogramme.'}</p>
      ${space?.used_bytes > 100 * 1048576 ? `<p class="note">Viele Fotos (${mb(space.used_bytes)} MB): Die ZIP-Datei lieber am Computer erstellen, auf dem Handy reicht der Speicher sonst womöglich nicht.</p>` : ''}
      ${restoring ? restoreHtml(app.membership.display_name) : ''}
      <h3 class="cfg-sec">Darstellung</h3>
      <div class="cfg-list"><div class="cfg-row cfg-segrow">${t('Erscheinung')}
        <div class="seg seg-wide" role="group" aria-label="Darstellung">
          ${THEMES.map(([v, label]) => `<button type="button" data-act="theme" data-v="${v}" aria-pressed="${store.theme() === v}">${label}</button>`).join('')}
        </div></div></div>
      <p class="cfg-note">Gilt nur auf diesem Gerät. „System“ folgt der Einstellung des Handys.</p>
      <h3 class="cfg-sec">Haushalt</h3>
      ${renaming ? `<form class="card stack" data-form="rename"><label class="field"><span>Name des Haushalts</span>
          <input class="input" id="hhName" maxlength="80" required value="${esc(hhName)}"></label>
          <div class="btn-row"><button class="btn primary" type="submit">Speichern</button><button class="btn ghost" type="button" data-act="toggleRename">Abbrechen</button></div></form>` : ''}
      ${(app.isAdmin && !renaming) || others.length ? `<div class="cfg-list">
        ${app.isAdmin && !renaming ? `<button type="button" class="cfg-row has-b" data-act="toggleRename">${badge('indigo', 'edit')}${t('Haushalt umbenennen')}<span class="cfg-val">${chev()}</span></button>` : ''}
        ${others.map(m => `<button type="button" class="cfg-row has-b" data-act="switch" data-id="${m.household_id}">${badge('purple', 'swap')}${t(`Wechseln zu „${esc(m.households?.name)}“`)}<span class="cfg-val">${chev()}</span></button>`).join('')}
      </div>` : ''}
      <div class="cfg-list">
        <button type="button" class="cfg-row cfg-action danger" data-act="leave">${t(armedLeave ? 'Wirklich austreten?' : 'Haushalt verlassen')}</button>
        <button type="button" class="cfg-row cfg-action" data-act="signOut">${t('Abmelden')}</button>
      </div>
      <p class="cfg-note">${!armedLeave ? '' : list.length === 1 ? 'Du bist das einzige Mitglied: Danach kommt niemand mehr an diesen Haushalt. Zurück geht es nur über eine Sicherung, also vorher eine herunterladen. ' : 'Du siehst danach nichts mehr aus diesem Haushalt. Zurück geht es nur mit einer neuen Einladung. '}Angemeldet mit ${esc(app.user.email)}</p>`;
  },
  // Rückfragen („Wirklich?“) gelten nur, solange die Seite offen ist
  leave() { armed = armedPerson = null; armedLeave = false; },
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
    memberMenu(el, ctx) { openMember = openMember === el.dataset.id ? null : el.dataset.id; armed = null; ctx.rerender(); },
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
      // Begonnenes Verschieben, Einräumen oder Prüfen gehört zum verlassenen Haushalt
      store.setMoving(null);
      store.setStow(null);
      store.setCheckRound(null);
      store.setLastPlace(null);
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
      const lbl = el.querySelector('.lbl') ?? el; // Fortschritt nur im Text, Plakette bleibt
      const label = lbl.textContent;
      const lock = await wakeLock();
      try {
        const data = await exportHousehold(ctx.app.household);
        const { blob, photos, missing } = await backupZip(data, ctx.app.membership.households?.name, downloadFile, (i, n) => {
          lbl.textContent = `Fotos ${i} von ${n} …`;
        });
        const file = new File([blob], `qrate-sicherung-${today()}.zip`, { type: 'application/zip' });
        await deliver(file, ctx, missing ? `Sicherung erstellt, ${missing} ${missing === 1 ? 'Foto fehlt' : 'Fotos fehlen'} (siehe fehlende-fotos.txt)`
          : `Sicherung erstellt: ${data.boxes.length + data.items.length} Einträge, ${photos} ${photos === 1 ? 'Foto' : 'Fotos'}`, missing ? 'error' : '');
      } finally {
        lbl.textContent = label;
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
      // Erst abmelden: Danach ist die Sitzung gelöscht und der Server erführe nichts davon
      const theme = store.theme();
      try { await auth.signOut(); } finally {
        store.clearAll();
        store.setTheme(theme);
      }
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
function storageRow(s) {
  const share = Math.max(s.used_bytes / s.limit_bytes, s.files / s.limit_files);
  const pct = Math.min(100, Math.round(share * 100));
  const used = s.used_bytes > 0 && s.used_bytes < 1048576 ? 'Unter 1' : mb(s.used_bytes);
  return `<div class="cfg-row has-b">${badge(share >= 0.8 ? 'orange' : 'blue', 'camera')}<span class="t"><b>Fotospeicher</b>
    <small>${used} von ${mb(s.limit_bytes)} MB, ${s.files} von ${s.limit_files} Fotos${share >= 1 ? '. Voll: Neue Fotos gehen erst, wenn alte gelöscht sind.' : share >= 0.8 ? '. Fast voll.' : ''}</small>
    <div class="meter${share >= 0.8 ? ' warn' : ''}" role="meter" aria-label="Fotospeicher belegt" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="width:${pct}%"></span></div></span></div>`;
}
