// Testumgebung: ersetzt js/core/api.js (per Import-Map) durch dieselben Funktionen auf PGlite im Browser.
// Gleiche Migrationen, gleiche Row-Level-Security – nur die Übersetzung der Supabase-Abfragen ist hier nachgebaut.
// Nutzer wählen: ?as=alex | robin | neu | fremd  (wird in sessionStorage gemerkt)
import { PGlite } from '/node_modules/@electric-sql/pglite/dist/index.js';
import { pg_trgm } from '/node_modules/@electric-sql/pglite/dist/contrib/pg_trgm.js';
import { AUTH_STUB, AUTH_GRANTS, MIGRATIONS } from '/tests/helpers/auth-stub.js';
export { errorText } from '/js/core/errors.js';

const USERS = {
  alex: { id: '11111111-1111-4111-8111-111111111111', email: 'alex@example.org' },
  robin: { id: '22222222-2222-4222-8222-222222222222', email: 'robin@example.org' },
  neu: { id: '33333333-3333-4333-8333-333333333333', email: 'neu@example.org' },
  fremd: { id: '44444444-4444-4444-8444-444444444444', email: 'fremd@example.org' }
};

// window.location: "location" ist unten eine exportierte Funktion
const param = new URL(window.location.href).searchParams.get('as');
if (param) sessionStorage.setItem('qr_mock_user', param);
let current = sessionStorage.getItem('qr_mock_user') ?? 'alex';
if (current === 'none') current = null;
const authListeners = [];

// Die Datenbank liegt in IndexedDB: Neuladen und Nutzerwechsel sehen denselben Stand (wie bei einem echten Server).
// ?reset=1 legt sie neu an.
let db;
export const ready = (async () => {
  const reset = new URL(window.location.href).searchParams.has('reset');
  if (reset) await new Promise(ok => { const r = indexedDB.deleteDatabase('/pglite/qr-mock'); r.onsuccess = r.onerror = r.onblocked = ok; });
  db = new PGlite('idb://qr-mock', { extensions: { pg_trgm } });
  const exists = (await db.query(`select to_regclass('public.boxes') as t`)).rows[0].t;
  if (!exists) {
    await db.exec(AUTH_STUB);
    for (const f of MIGRATIONS) await db.exec(await (await fetch('/supabase/migrations/' + f)).text());
    await db.exec(AUTH_GRANTS);
    for (const u of Object.values(USERS)) await db.query('insert into auth.users (id, email) values ($1, $2)', [u.id, u.email]);
    await seed();
  }
  window.__mockCodes = {
    k: (await db.query(`select code from public.labels where kind = 'K' and household_id = (select id from public.households order by created_at limit 1) order by number`)).rows.map(r => r.code),
    o: (await db.query(`select code from public.labels where kind = 'O' and household_id = (select id from public.households order by created_at limit 1) order by number`)).rows.map(r => r.code),
    q: (await db.query(`select code from public.labels where kind = 'Q' and household_id = (select id from public.households order by created_at limit 1) order by number`)).rows.map(r => r.code)
  };
  window.__mockReady = true;
})();
ready.catch(e => { window.__mockError = String(e?.stack ?? e); console.error('Testumgebung:', e); });

// Jede Abfrage in einer eigenen Transaktion mit "set local role": parallele Aufrufe können sich nicht mischen.
// seed() ruft as() noch während "ready" läuft, deshalb wartet erst q()/one() auf ready.
async function as(userKey, fn) {
  const u = userKey ? USERS[userKey] : null;
  return db.transaction(async tx => {
    await tx.exec(`set local request.jwt.claim.sub = '${u?.id ?? ''}'; set local role ${u ? 'authenticated' : 'anon'};`);
    return fn({
      q: async (sql, params) => (await tx.query(sql, params)).rows,
      one: async (sql, params) => (await tx.query(sql, params)).rows[0] ?? null
    });
  });
}
const q = async (sql, params) => { await ready; return as(current, t => t.q(sql, params)); };
const one = async (sql, params) => { await ready; return as(current, t => t.one(sql, params)); };
const rpc = async (name, args) => {
  const keys = Object.keys(args);
  const row = await one(`select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map(k => args[k]));
  return row?.r;
};

async function seed() {
  const run = (user, sql, params) => as(user, t => t.q(sql, params));
  const call = async (user, name, args) => {
    const keys = Object.keys(args);
    return (await run(user, `select public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) as r`, keys.map(k => args[k])))[0].r;
  };
  const h = await call('alex', 'create_household', { p_name: 'Wohnung', p_display_name: 'Alex' });
  const inv = await call('alex', 'create_invite', { p_household: h });
  await call('robin', 'accept_invite', { p_token: inv.token, p_display_name: 'Robin' });
  const robinMember = (await db.query('select id from public.members where user_id = $1', [USERS.robin.id])).rows[0].id;
  await call('alex', 'set_member_status', { p_member: robinMember, p_action: 'approve' });
  const k = await run('alex', 'select * from public.reserve_labels($1, $2, $3)', [h, 'K', 12]);
  await run('alex', 'select * from public.reserve_labels($1, $2, $3)', [h, 'O', 2]);
  const nq = await run('alex', 'select * from public.reserve_labels($1, $2, $3)', [h, 'Q', 8]);
  // Orte: Keller › Regal 1 und Dachboden; die übrigen neutralen Etiketten bleiben frei
  const keller = (await call('alex', 'claim_label', { p_code: nq[0].code, p_name: 'Keller', p_type: 'room' })).id;
  const regal = (await call('alex', 'claim_label', { p_code: nq[1].code, p_name: 'Regal 1', p_type: 'rack', p_parent: keller })).id;
  const dach = (await call('alex', 'claim_label', { p_code: nq[2].code, p_name: 'Dachboden', p_type: 'room' })).id;
  const locs = [regal, dach];
  const boxes = [
    ['robin', 'Weihnachtsdeko', 1, ['2x Lichterkette innen', '12x Christbaumkugeln rot', 'Baumspitze Stern', 'Verlängerungskabel 5 m']],
    ['alex', 'Werkzeug', 0, ['Akkuschrauber', 'Bit-Set', 'Wasserwaage 60 cm', 'Schrauben & Dübel, gemischt']],
    ['alex', 'Kabel & Adapter', 0, ['3x HDMI-Kabel 2 m', 'HDMI-Adapter USB-C', '4x Netzwerkkabel', '5x USB-Ladegeräte']],
    ['robin', 'Camping', null, ['Zelt 3 Personen', '2x Isomatten', 'Gaskocher', '3x Stirnlampen']]
  ];
  for (const [i, [user, name, li, items]] of boxes.entries()) {
    const b = await call(user, 'claim_label', { p_code: k[i].code, p_name: name, p_parent: li == null ? null : locs[li] });
    for (const s of items) {
      const m = s.match(/^(\d+)x (.+)$/);
      await run(i % 2 && s === items.at(-1) ? 'alex' : user, 'insert into public.items (box_id, name, qty) values ($1, $2, $3)', [b.id, m ? m[2] : s, m ? Number(m[1]) : 1]);
    }
  }
}

// ---------- Schnittstelle wie js/core/api.js ----------

export function initApi() {}

export const auth = {
  async session() { await ready; return current ? { user: USERS[current] } : null; },
  onChange(cb) { authListeners.push(cb); },
  async sendCode() { await ready; },
  async verifyCode(email) {
    const key = Object.keys(USERS).find(k => USERS[k].email === email) ?? 'neu';
    if (!key) throw new Error('Token has expired or is invalid');
    current = key;
    sessionStorage.setItem('qr_mock_user', key);
  },
  async signOut() {
    current = null;
    sessionStorage.setItem('qr_mock_user', 'none');
    for (const cb of authListeners) cb('SIGNED_OUT', null);
  }
};

export const memberships = userId => q(`select m.id, m.household_id, m.role, m.status, m.display_name, json_build_object('name', h.name) as households
  from public.members m left join public.households h on h.id = m.household_id where m.user_id = $1`, [userId]);
export const members = h => q('select id, user_id, display_name, role, status, created_at from public.members where household_id = $1 order by created_at', [h]);
export const createHousehold = (name, displayName) => rpc('create_household', { p_name: name, p_display_name: displayName });
export const importHousehold = (data, name, displayName) => rpc('import_household', { p_data: data, p_name: name, p_display_name: displayName });
export const renameHousehold = (h, name) => q('update public.households set name = $2 where id = $1', [h, name]);
export const createInvite = h => rpc('create_invite', { p_household: h });
export const acceptInvite = (token, displayName) => rpc('accept_invite', { p_token: token, p_display_name: displayName });
export const setMemberStatus = (memberId, action) => rpc('set_member_status', { p_member: memberId, p_action: action });
export const setMemberRole = (memberId, role) => rpc('set_member_role', { p_member: memberId, p_role: role });
export const leaveHousehold = h => rpc('leave_household', { p_household: h });

export const resolve = code => rpc('resolve_label', { p_code: code });
export const claim = (code, name, type, parentId) => rpc('claim_label', { p_code: code, p_name: name, p_type: type || null, p_parent: parentId || null });
export const reserveLabels = (h, kind, count) => q('select * from public.reserve_labels($1, $2, $3)', [h, kind, count]);
export const blockLabel = code => rpc('block_label', { p_code: code });
export const relabel = (id, code) => rpc('relabel', { p_id: id, p_code: code });
export const labels = h => q('select code, kind, number, status from public.labels where household_id = $1 order by kind, number', [h]);
export async function codeForNumber(h, kind, number) {
  return (await one('select code from public.labels where household_id = $1 and kind = $2 and number = $3', [h, kind, number]))?.code ?? null;
}

export const things = h => q(`select b.id, b.name, b.type, b.parent_id, b.checked_at,
  json_build_array(json_build_object('count', (select count(*)::int from public.items i where i.box_id = b.id and i.removed_at is null))) as items
  from public.boxes b where b.household_id = $1 order by b.name`, [h]);

export async function overview(h) {
  const [boxes, free, events, taken] = await Promise.all([
    things(h),
    one(`select count(*)::int as n from public.labels where household_id = $1 and status = 'free'`, [h]),
    q('select id, box_id, actor_id, action, detail, at from public.events where household_id = $1 order by at desc limit 8', [h]),
    q(`select i.id, i.name, i.qty, i.removed_at, i.removed_by, i.box_id, json_build_object('name', b.name) as boxes
       from public.items i join public.boxes b on b.id = i.box_id
       where i.household_id = $1 and i.removed_at is not null order by i.removed_at desc limit 10`, [h])
  ]);
  return { boxes, freeLabels: free.n, events, taken };
}

export const box = id => rpc('get_thing', { p_id: id });
export const changeType = (id, type) => rpc('change_type', { p_id: id, p_type: type });
export const removedItems = boxId => q('select id, name, qty, removed_at, removed_by from public.items where box_id = $1 and removed_at is not null order by removed_at desc limit 30', [boxId]);
export const boxEvents = boxId => q('select id, actor_id, action, detail, at from public.events where box_id = $1 order by at desc limit 15', [boxId]);
export async function addItems(boxId, list) {
  await ready;
  return as(current, async t => {
    const out = [];
    for (const x of list) out.push(...await t.q('insert into public.items (box_id, name, qty) values ($1, $2, $3) returning id', [boxId, x.name, x.qty]));
    return out;
  });
}
export async function updateItem(id, patch) {
  const keys = Object.keys(patch);
  return q(`update public.items set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map(k => patch[k])]);
}
export const removeItem = id => updateItem(id, { removed_at: new Date().toISOString() });
export const restoreItem = id => updateItem(id, { removed_at: null });
export const renameBox = (id, name) => q('update public.boxes set name = $2 where id = $1', [id, name]);
export const moveBox = (id, parentId) => q('update public.boxes set parent_id = $2 where id = $1', [id, parentId || null]);

// Fotos: Zeilen und Storage-Objekte in PGlite (mit denselben Policies), die Bilddaten nur im Speicher dieser Seite.
const photoBlobs = new Map();
const fileBlobs = new Map(); // Pfad → Blob, für die ZIP-Sicherung
const PHOTO_MISSING = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 3"><rect width="4" height="3" fill="#8E8E93"/></svg>');
export async function photos(boxId) {
  const rows = await q('select id, path, created_by, created_at from public.box_photos where box_id = $1 order by created_at', [boxId]);
  const visible = new Set((await q(`select name from storage.objects where bucket_id = 'box-photos'`)).map(r => r.name));
  return rows.map(r => ({ ...r, url: visible.has(r.path) ? (photoBlobs.get(r.path) ?? PHOTO_MISSING) : null }));
}
export async function addPhoto(householdId, boxId, blob) {
  await ready;
  const path = `${householdId}/${boxId}/${crypto.randomUUID()}.jpg`;
  await as(current, async t => {
    await t.q(`insert into storage.objects (bucket_id, name, metadata) values ('box-photos', $1, jsonb_build_object('size', $2::bigint))`, [path, blob.size]);
    await t.q('insert into public.box_photos (box_id, path) values ($1, $2)', [boxId, path]);
  });
  photoBlobs.set(path, URL.createObjectURL(blob));
  fileBlobs.set(path, blob);
}
export async function deletePhoto(photo) {
  await q('delete from public.box_photos where id = $1', [photo.id]);
  await q(`delete from storage.objects where bucket_id = 'box-photos' and name = $1`, [photo.path]);
}

export async function itemPhotos(boxId) {
  const rows = await q('select id, item_id, path, cutout, created_by, created_at from public.item_photos where box_id = $1', [boxId]);
  const visible = new Set((await q(`select name from storage.objects where bucket_id = 'box-photos'`)).map(r => r.name));
  return rows.map(r => ({ ...r, url: visible.has(r.path) ? (photoBlobs.get(r.path) ?? PHOTO_MISSING) : null }));
}
export async function setItemPhoto(householdId, boxId, itemId, blob, cutout) {
  await ready;
  const path = `${householdId}/${boxId}/items/${crypto.randomUUID()}.${blob.type === 'image/png' ? 'png' : 'jpg'}`;
  await as(current, async t => {
    await t.q(`insert into storage.objects (bucket_id, name, metadata) values ('box-photos', $1, jsonb_build_object('size', $2::bigint))`, [path, blob.size]);
    const old = await t.q('delete from public.item_photos where item_id = $1 returning path', [itemId]);
    await t.q('insert into public.item_photos (item_id, path, cutout) values ($1, $2, $3)', [itemId, path, cutout]);
    for (const o of old) await t.q(`delete from storage.objects where bucket_id = 'box-photos' and name = $1`, [o.path]);
  });
  photoBlobs.set(path, URL.createObjectURL(blob));
  fileBlobs.set(path, blob);
}
export async function deleteItemPhoto(photo) {
  await q('delete from public.item_photos where id = $1', [photo.id]);
  await q(`delete from storage.objects where bucket_id = 'box-photos' and name = $1`, [photo.path]);
}

export const householdStorage = async h => (await q('select * from public.household_storage($1)', [h]))[0];

// Prüfen
export const checkThing = id => rpc('check_thing', { p_id: id });

// Kauf und Garantie: Datum als YYYY-MM-DD und Preis als Zahl wie bei PostgREST
const BUY_SQL = `select id, box_id, item_id, to_char(bought_on, 'YYYY-MM-DD') as bought_on, price::float8 as price, shop, serial,
  to_char(warranty_until, 'YYYY-MM-DD') as warranty_until, receipt_path from public.purchases`;
export async function purchasesFor(boxId, itemIds) {
  const rows = await q(`${BUY_SQL} where box_id = $1 or item_id = any($2::uuid[])`, [boxId, itemIds]);
  const visible = new Set((await q(`select name from storage.objects where bucket_id = 'box-photos'`)).map(r => r.name));
  return rows.map(r => ({ ...r, receipt_url: r.receipt_path && visible.has(r.receipt_path) ? (photoBlobs.get(r.receipt_path) ?? PHOTO_MISSING) : null }));
}
const BUY_FIELDS = ['bought_on', 'price', 'shop', 'serial', 'warranty_until', 'receipt_path'];
export async function savePurchase(id, target, fields) {
  const keys = BUY_FIELDS.filter(k => k in fields);
  if (id) return q(`update public.purchases set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map(k => fields[k])]);
  const t = Object.keys(target)[0];
  return q(`insert into public.purchases (${[t, ...keys].join(', ')}) values (${[t, ...keys].map((_, i) => '$' + (i + 1)).join(', ')})`,
    [target[t], ...keys.map(k => fields[k])]);
}
export const deletePurchase = id => q('delete from public.purchases where id = $1', [id]);
export async function uploadReceipt(householdId, blob) {
  await ready;
  const path = `${householdId}/receipts/${crypto.randomUUID()}.jpg`;
  await q(`insert into storage.objects (bucket_id, name, metadata) values ('box-photos', $1, jsonb_build_object('size', $2::bigint))`, [path, blob.size]);
  photoBlobs.set(path, URL.createObjectURL(blob));
  fileBlobs.set(path, blob);
  return path;
}
export const dropFile = path => q(`delete from storage.objects where bucket_id = 'box-photos' and name = $1`, [path]);
export const warrantiesUntil = (h, from, until) => q(`select p.id, p.box_id, p.item_id, to_char(p.warranty_until, 'YYYY-MM-DD') as warranty_until,
    case when b.id is null then null else json_build_object('name', b.name) end as boxes,
    case when i.id is null then null else json_build_object('name', i.name, 'box_id', i.box_id, 'removed_at', i.removed_at) end as items
  from public.purchases p left join public.boxes b on b.id = p.box_id left join public.items i on i.id = p.item_id
  where p.household_id = $1 and p.warranty_until between $2 and $3 order by p.warranty_until`, [h, from, until]);
// Ohne Bilddaten (z. B. nach Neuladen) ein kleines graues PNG, damit die ZIP trotzdem entsteht
const GREY_PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN89+7dfwAJ8wPx2wZ1aQAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));
export async function downloadFile(path) {
  const visible = (await q(`select 1 from storage.objects where bucket_id = 'box-photos' and name = $1`, [path])).length;
  if (!visible) throw new Error('Object not found');
  return fileBlobs.get(path) ?? new Blob([GREY_PNG], { type: 'image/png' });
}

// Ausleihen
export const EXPORT_TABLES = ['labels', 'boxes', 'items', 'events', 'box_photos', 'item_photos', 'purchases', 'borrowers', 'lendings', 'members'];
const KEY = t => (t === 'labels' ? 'code' : 'id'); // Sortierung für seitenweises Lesen
export async function exportHousehold(h) {
  const data = {};
  for (const t of EXPORT_TABLES) data[t] = await q(`select * from public.${t} where household_id = $1 order by ${KEY(t)}`, [h]);
  return data;
}
export const borrowers = h => q('select id, name, phone from public.borrowers where household_id = $1 order by name', [h]);
export const addBorrower = (h, name, phone) =>
  one('insert into public.borrowers (household_id, name, phone) values ($1, $2, $3) returning id, name, phone', [h, name, phone || null]);
export const deleteBorrower = id => q('delete from public.borrowers where id = $1', [id]);
const LEND_SQL = `select l.id, l.box_id, l.borrower_id, l.lent_at, to_char(l.remind_at, 'YYYY-MM-DD') as remind_at, l.returned_at, l.note,
  case when p.id is null then null else json_build_object('name', p.name, 'phone', p.phone) end as borrowers,
  json_build_object('name', b.name, 'type', b.type) as boxes
  from public.lendings l left join public.borrowers p on p.id = l.borrower_id join public.boxes b on b.id = l.box_id`;
export const boxLendings = boxId => q(`${LEND_SQL} where l.box_id = $1 order by l.lent_at desc limit 20`, [boxId]);
export const openLendings = h => q(`${LEND_SQL} where l.household_id = $1 and l.returned_at is null order by l.remind_at nulls last`, [h]);
export const lend = (boxId, borrowerId, remindAt, note) =>
  q('insert into public.lendings (box_id, borrower_id, remind_at, note) values ($1, $2, $3, $4)', [boxId, borrowerId, remindAt || null, note || null]);
export const returnLending = id => q('update public.lendings set returned_at = now() where id = $1', [id]);
export const remindLater = (id, remindAt) => q('update public.lendings set remind_at = $2 where id = $1', [id, remindAt]);

export const search = (h, term) => q('select * from public.search($1, $2)', [h, term]);
