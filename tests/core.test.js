import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLabelInput, humanNumber, cleanCode, labelUrl, inviteUrl } from '../js/core/code.js';
import { reminderIcs, inDays } from '../js/core/ics.js';
import { parseQuick } from '../js/core/parse.js';

test('humanNumber', () => {
  assert.equal(humanNumber('K', 42), 'K-0042');
  assert.equal(humanNumber('O', 7), 'O-007');
  assert.equal(humanNumber('K', null), 'K-????');
  assert.equal(humanNumber('Q', 42), '#0042');
});

test('cleanCode: Crockford-Verwechsler', () => {
  assert.equal(cleanCode('7kx2-m9qd'), '7KX2M9QD');
  assert.equal(cleanCode('OIL1'), '0111');
  assert.equal(cleanCode(null), '');
});

test('parseLabelInput: Adresse, Code, Nummer, Unsinn', () => {
  const url = labelUrl('https://st0ptv.github.io/QRate/', '7KX2M9QD');
  assert.equal(url, 'https://st0ptv.github.io/QRate/?k=7KX2M9QD');
  assert.deepEqual(parseLabelInput(url), { code: '7KX2M9QD' });
  assert.deepEqual(parseLabelInput(' 7kx2m9qd '), { code: '7KX2M9QD' });
  assert.deepEqual(parseLabelInput('K-0003'), { kind: 'K', number: 3 });
  assert.deepEqual(parseLabelInput('o 12'), { kind: 'O', number: 12 });
  assert.deepEqual(parseLabelInput('#0042'), { kind: 'Q', number: 42 });
  assert.deepEqual(parseLabelInput('42'), { kind: 'Q', number: 42 });
  assert.deepEqual(parseLabelInput('23456789'), { code: '23456789' });
  assert.equal(parseLabelInput('hallo'), null);
  assert.equal(parseLabelInput(''), null);
  assert.equal(parseLabelInput('https://example.org/'), null);
});

test('inviteUrl ersetzt alte Parameter', () => {
  assert.equal(inviteUrl('https://a.example/app/?k=X#/box', 'ABC'), 'https://a.example/app/?invite=ABC');
});

test('parseQuick: Mengen vorn und hinten', () => {
  assert.deepEqual(parseQuick('3x Christbaumkugeln, Lichterkette, Kabelbinder x20'), [
    { name: 'Christbaumkugeln', qty: 3 },
    { name: 'Lichterkette', qty: 1 },
    { name: 'Kabelbinder', qty: 20 }
  ]);
  assert.deepEqual(parseQuick('2 Isomatten und Gaskocher\nStirnlampen 4x'), [
    { name: 'Isomatten', qty: 2 },
    { name: 'Gaskocher', qty: 1 },
    { name: 'Stirnlampen', qty: 4 }
  ]);
});

test('parseQuick: Zahl im Namen bleibt stehen', () => {
  assert.deepEqual(parseQuick('Wasserwaage 60 cm; HDMI-Kabel 2 m'), [
    { name: 'Wasserwaage 60 cm', qty: 1 },
    { name: 'HDMI-Kabel 2 m', qty: 1 }
  ]);
  assert.deepEqual(parseQuick('Schrauben M4x20'), [{ name: 'Schrauben M4x20', qty: 1 }]);
});

test('parseQuick: leer und Grenzen', () => {
  assert.deepEqual(parseQuick(' , ;\n'), []);
  assert.deepEqual(parseQuick('0x Nichts'), []);
  assert.equal(parseQuick('99999999 Sand')[0].name, '99999999 Sand');
  assert.equal(parseQuick('x'.repeat(200))[0].name.length, 120);
});

test('Kalendereintrag: Datum, Alarm, Sonderzeichen maskiert', () => {
  const ics = reminderIcs({ uid: 'abc', date: '2027-02-16', title: 'Akkuschrauber zurückholen (bei Robin)', description: 'mit 2 Akkus, Ladegerät; Koffer' });
  assert.match(ics, /DTSTART:20270216T090000\r\n/);
  assert.match(ics, /BEGIN:VALARM\r\nACTION:DISPLAY/);
  assert.ok(ics.includes('DESCRIPTION:mit 2 Akkus\\, Ladegerät\\; Koffer'));
  assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n') && ics.endsWith('END:VCALENDAR\r\n'));
  assert.equal(inDays(90, new Date(2026, 10, 16)), '2027-02-14');
});

// ---------- Kauf und Garantie ----------
import { parsePrice, plusYears, warrantyState, dayText } from '../js/core/warranty.js';

test('Preis lesen: deutsch, englisch, mit Tausenderpunkt, leer, Unsinn', () => {
  assert.equal(parsePrice('249,90'), 249.9);
  assert.equal(parsePrice('1.299,90 €'), 1299.9);
  assert.equal(parsePrice('1299.9'), 1299.9);
  assert.equal(parsePrice('1.299'), 1299);
  assert.equal(parsePrice(' 12 '), 12);
  assert.equal(parsePrice(''), null);
  assert.ok(Number.isNaN(parsePrice('zwölf')));
  assert.ok(Number.isNaN(parsePrice('-5')));
  assert.ok(Number.isNaN(parsePrice('1,999')));
});

test('Garantie: Jahre addieren (auch 29.02.), Zustand', () => {
  assert.equal(plusYears('2025-03-01', 2), '2027-03-01');
  assert.equal(plusYears('2024-02-29', 1), '2025-02-28');
  assert.equal(plusYears('2024-02-29', 4), '2028-02-29');
  assert.equal(warrantyState(null), null);
  assert.equal(warrantyState('2026-01-01', '2026-06-01'), 'over');
  assert.equal(warrantyState('2026-07-01', '2026-06-01'), 'soon');
  assert.equal(warrantyState('2027-01-01', '2026-06-01'), 'ok');
  assert.equal(dayText('2027-03-01'), '01.03.2027');
});

// ---------- ZIP und Inventarliste ----------
import { crc32, makeZip, safeName } from '../js/core/zip.js';
import { inventoryCsv, filePaths, backupZip } from '../js/core/backup.js';

test('ZIP: CRC32, Aufbau, Namen in UTF-8', async () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xCBF43926);
  const zip = new Uint8Array(await (await makeZip([{ name: 'a.txt', data: 'Hallo' }, { name: 'fotos/ä.jpg', data: new Uint8Array([1, 2, 3]) }])).arrayBuffer());
  const v = new DataView(zip.buffer);
  assert.equal(v.getUint32(0, true), 0x04034B50);
  const end = zip.length - 22;
  assert.equal(v.getUint32(end, true), 0x06054B50);
  assert.equal(v.getUint16(end + 10, true), 2);
  const cd = v.getUint32(end + 16, true);
  assert.equal(v.getUint32(cd, true), 0x02014B50);
  assert.equal(cd, 30 + 5 + 5 + 30 + 'fotos/ä.jpg'.length + 1 + 3); // ä hat 2 Bytes
});

test('Inventarliste: Pfad, Kaufdaten, Formeln entschärft, entnommene fehlen', () => {
  const data = {
    boxes: [{ id: 'r', name: 'Keller', type: 'room', parent_id: null }, { id: 'k', name: 'Kiste 1', type: 'box', parent_id: 'r' },
      { id: 't', name: 'Fernseher', type: 'thing', parent_id: 'r', note: '=HYPERLINK("x")' }],
    items: [{ id: 'i1', box_id: 'k', name: 'Bohrer; groß', qty: 2 }, { id: 'i2', box_id: 'k', name: 'Weg', qty: 1, removed_at: '2026-01-01' }],
    purchases: [{ box_id: 't', bought_on: '2025-03-01', price: 499.9, warranty_until: '2027-03-01', receipt_path: 'h/receipts/a.jpg' },
      { item_id: 'i1', serial: 'SN-1', bought_on: new Date(Date.UTC(2024, 4, 7)) }],
    box_photos: [{ path: 'h/k/1.jpg' }], item_photos: [{ path: 'h/k/items/2.png' }]
  };
  const csv = inventoryCsv(data);
  assert.ok(csv.startsWith('﻿Ort;Ding;Typ;Gegenstand'));
  assert.ok(csv.includes('Keller;Fernseher;Gegenstand;;;"\'=HYPERLINK(""x"")";01.03.2025;499,90;;;01.03.2027;fotos/h/receipts/a.jpg'), csv);
  assert.ok(csv.includes('Keller;Kiste 1;Kiste;"Bohrer; groß";2;;07.05.2024;;;SN-1;;'), csv);
  assert.ok(!csv.includes('Weg'));
  assert.deepEqual(filePaths(data), ['h/k/1.jpg', 'h/k/items/2.png', 'h/receipts/a.jpg']);
});

test('ZIP-Sicherung: fehlende Fotos werden aufgelistet', async () => {
  const data = { boxes: [], items: [], box_photos: [{ path: 'h/k/1.jpg' }, { path: 'h/k/2.jpg' }] };
  const load = async p => { if (p.endsWith('2.jpg')) throw new Error('weg'); return new Blob([new Uint8Array([9])]); };
  const steps = [];
  const r = await backupZip(data, 'Test', load, (i, n) => steps.push(`${i}/${n}`));
  assert.deepEqual([r.photos, r.missing], [1, 1]);
  assert.deepEqual(steps, ['1/2', '2/2']);
  const text = new TextDecoder().decode(new Uint8Array(await r.blob.arrayBuffer()));
  assert.ok(text.includes('fehlende-fotos.txt') && text.includes('fotos/h/k/1.jpg') && text.includes('"schemaVersion": 9'));
});

test('ZIP: Namen ohne Ausbruch aus dem Zielordner', async () => {
  assert.equal(safeName('fotos/h/k/1.jpg'), 'fotos/h/k/1.jpg');
  assert.equal(safeName('fotos/../../etc/passwd'), 'fotos/etc/passwd');
  assert.equal(safeName('/abs\\win\\..\\x.jpg'), 'abs/win/x.jpg');
  assert.equal(safeName('fotos/./a\u0000b.jpg'), 'fotos/ab.jpg');
  assert.throws(() => safeName('../..'), /bad_request/);
  const zip = new Uint8Array(await (await makeZip([{ name: 'fotos/../x.txt', data: 'a' }])).arrayBuffer());
  assert.equal(new TextDecoder().decode(zip.subarray(30, 30 + 11)), 'fotos/x.txt');
});

test('ZIP: zu viele Dateien geben einen klaren Fehler', async () => {
  const files = Array.from({ length: 65536 }, (_, i) => ({ name: `f${i}`, data: '' }));
  await assert.rejects(makeZip(files), /zip_too_many/);
});

test('ZIP-Sicherung: Foto wird nach einem Fehler einmal neu geladen', async () => {
  const data = { boxes: [], items: [], box_photos: [{ path: 'h/k/1.jpg' }] };
  let calls = 0;
  const load = async () => { if (++calls === 1) throw new Error('Failed to fetch'); return new Blob([new Uint8Array([7])]); };
  const r = await backupZip(data, 'Test', load);
  assert.deepEqual([r.photos, r.missing, calls], [1, 0, 2]);
});

// ---------- Sicherung einspielen ----------
import { readZip } from '../js/core/zip.js';
import { readBackup, restoreBackup } from '../js/core/restore.js';

test('readZip liest, was makeZip schreibt, und schützt die Namen', async () => {
  const zip = await makeZip([{ name: 'a.txt', data: 'Hallo' }, { name: 'fotos/h/b/x.jpg', data: new Uint8Array([1, 2, 3]) }]);
  const files = await readZip(zip);
  assert.deepEqual([...files.keys()], ['a.txt', 'fotos/h/b/x.jpg']);
  assert.equal(await files.get('a.txt').text(), 'Hallo');
  assert.deepEqual([...new Uint8Array(await files.get('fotos/h/b/x.jpg').arrayBuffer())], [1, 2, 3]);
  const evil = await readZip(await makeZip([{ name: '../../etc/x', data: 'x' }]));
  assert.deepEqual([...evil.keys()], ['etc/x']);
  await assert.rejects(readZip(new Blob(['kein zip'])), /bad_backup/);
});

test('restoreBackup: legt an, lädt Fotos, Beleg und Gegenstandsfoto zur neuen ID', async () => {
  const data = {
    boxes: [{ id: 'b1' }], items: [{ id: 'i1', box_id: 'b1' }],
    box_photos: [{ box_id: 'b1', path: 'h/b1/p.jpg' }, { box_id: 'b1', path: 'h/b1/weg.jpg' }],
    item_photos: [{ item_id: 'i1', path: 'h/b1/items/c.png', cutout: true }],
    purchases: [{ id: 'k1', item_id: 'i1', receipt_path: 'h/receipts/r.jpg' }]
  };
  const zip = await makeZip([
    { name: 'sicherung.json', data: JSON.stringify({ app: 'qrate', schemaVersion: 9, household: 'Alt', data }) },
    { name: 'fotos/h/b1/p.jpg', data: 'P' }, { name: 'fotos/h/b1/items/c.png', data: 'C' }, { name: 'fotos/h/receipts/r.jpg', data: 'R' }
  ]);
  const calls = [];
  const api = {
    importHousehold: async (d, name) => { calls.push(['import', name]); return { household_id: 'H', boxes: { b1: 'B' }, items: { i1: 'I' }, purchases: { k1: 'K' }, skipped_labels: 1 }; },
    addPhoto: async (h, box, blob) => calls.push(['photo', h, box, blob.type]),
    setItemPhoto: async (h, box, item, blob, cutout) => calls.push(['item', h, box, item, blob.type, cutout]),
    uploadReceipt: async h => { calls.push(['receipt', h]); return 'H/receipts/neu.jpg'; },
    savePurchase: async (id, target, f) => calls.push(['buy', id, f.receipt_path])
  };
  const read = await readBackup(zip);
  assert.equal(read.backup.household, 'Alt');
  const r = await restoreBackup(api, read, 'Neu', 'Ich');
  assert.deepEqual(r, { householdId: 'H', photos: 3, missing: 1, skippedLabels: 1 });
  assert.deepEqual(calls, [['import', 'Neu'], ['photo', 'H', 'B', 'image/jpeg'], ['item', 'H', 'B', 'I', 'image/png', true],
    ['receipt', 'H'], ['buy', 'K', 'H/receipts/neu.jpg']]);
  await assert.rejects(readBackup(new Blob(['{"app":"anders"}'])), /bad_backup/);
});

test('Einspielen: neuere Version, kaputte Tabellen und beschädigte ZIP geben klare Fehler', async () => {
  const file = o => new Blob([JSON.stringify({ app: 'qrate', schemaVersion: 9, data: { boxes: [] }, ...o })]);
  assert.equal((await readBackup(file())).files.size, 0);
  await assert.rejects(readBackup(file({ schemaVersion: 99 })), /backup_newer/);
  // Fotos prüft die Datenbank nicht: ein Fehler fiele erst auf, wenn der Haushalt schon angelegt ist
  await assert.rejects(readBackup(file({ data: { boxes: [], box_photos: {} } })), /bad_backup/);
  await assert.rejects(readBackup(file({ data: { boxes: [], item_photos: [null] } })), /bad_backup/);

  const zip = new Uint8Array(await (await makeZip([{ name: 'sicherung.json', data: '{}' }, { name: 'fotos/a.jpg', data: new Uint8Array(50).fill(7) }])).arrayBuffer());
  const changed = fn => { const z = zip.slice(); fn(z, new DataView(z.buffer)); return new Blob([z]); };
  // Verzeichnis zeigt ins Leere oder zählt zu viele Einträge
  await assert.rejects(readZip(changed((z, v) => v.setUint32(z.length - 6, 99999, true))), /bad_backup/);
  await assert.rejects(readZip(changed((z, v) => v.setUint16(z.length - 12, 9, true))), /bad_backup/);
  // Ein gekipptes Byte im Foto: das Foto fehlt, der Rest bleibt lesbar
  const files = await readZip(changed(z => { z[z.indexOf(7, 60) + 20] = 9; }));
  assert.deepEqual([...files.keys()], ['sicherung.json']);
});

test('Abmelden: erst der Server, dann der lokale Speicher; nur dieses Gerät; Darstellung bleibt', async () => {
  const mem = new Map([['qr_auth', '"sitzung"'], ['qr_theme', '"dark"'], ['qr_cache', '{}'], ['tt_fremd', '1']]);
  const old = { window: globalThis.window, localStorage: globalThis.localStorage };
  // Object.keys(localStorage) muss die Schlüssel liefern, darum ein Proxy
  const localStorage = new Proxy({}, {
    get: (_, k) => ({ getItem: x => mem.get(x) ?? null, setItem: (x, v) => mem.set(x, v), removeItem: x => mem.delete(x) })[k],
    ownKeys: () => [...mem.keys()],
    getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true })
  });
  const calls = [];
  const signOut = async o => { calls.push([o?.scope, mem.has('qr_auth')]); return { error: new Error('Failed to fetch') }; };
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true, writable: true });
  globalThis.window = { supabase: { createClient: () => ({ auth: { signOut } }) } };
  try {
    (await import('../js/core/api.js')).initApi();
    const { default: household } = await import('../js/features/household.js');
    await household.actions.signOut(); // auch ohne Netz kein Fehler
    assert.deepEqual(calls, [['local', true]]);
    assert.deepEqual([...mem.keys()].sort(), ['qr_theme', 'tt_fremd']);
  } finally {
    globalThis.window = old.window;
    Object.defineProperty(globalThis, 'localStorage', { value: old.localStorage, configurable: true, writable: true });
  }
});
