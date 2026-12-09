-- QRate 0011: Sicherung wieder einspielen.
-- Legt aus dem Inhalt von sicherung.json (Feld "data") einen neuen Haushalt an. Wer einspielt, wird Admin.
-- Alle Dinge, Gegenstände, Personen, Ausleihen, Käufe und Etiketten bekommen neue IDs; die Etiketten behalten
-- ihren Code, damit die aufgeklebten QR-Codes weiter passen. Ist ein Code schon vergeben (z. B. derselbe
-- Haushalt besteht noch), bleibt das Ding ohne Etikett und die Antwort zählt es unter skipped_labels.
-- Fotos und Belege lädt die App danach hoch; dafür liefert die Funktion die Zuordnung alt → neu.
-- Verlauf: Einträge aus der Sicherung kommen zurück, ohne Person (die Konten gibt es im neuen Projekt nicht).

-- Während des Einspielens gelten Zeiten aus der Sicherung. Die Einstellung setzt nur import_household
-- (transaktionslokal); über die API lässt sie sich nicht setzen.
create or replace function public.importing()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(current_setting('qrate.import', true), '') = 'on'
$$;

create or replace function public.lendings_before_insert()
returns trigger language plpgsql set search_path = '' as $$
declare t text;
begin
  new.created_by := auth.uid();
  if not public.importing() then
    new.lent_at := now();
    new.returned_at := null;
  end if;
  select b.household_id, b.type into new.household_id, t from public.boxes b where b.id = new.box_id;
  if public.thing_group(t) = 'place' and not public.importing() then raise exception 'not_lendable'; end if;
  if new.borrower_id is not null and not exists (
    select 1 from public.borrowers p where p.id = new.borrower_id and p.household_id = new.household_id
  ) then
    raise exception 'no_access';
  end if;
  return new;
end $$;

-- Gegenstände in Einzelstücken gibt es in Sicherungen (z. B. entnommene nach einem Typwechsel): beim Einspielen erlaubt
create or replace function public.items_before_insert()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.created_by := auth.uid();
  select b.household_id into new.household_id from public.boxes b where b.id = new.box_id;
  if not public.importing() and (select public.thing_group(b.type) from public.boxes b where b.id = new.box_id) = 'single' then
    raise exception 'parent_single';
  end if;
  return new;
end $$;

create or replace function public.import_household(p_data jsonb, p_name text, p_display_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u uuid := public.require_user();
  h uuid;
  r jsonb;
  new_id uuid;
  m_box jsonb := '{}'; m_item jsonb := '{}'; m_person jsonb := '{}'; m_buy jsonb := '{}';
  skipped int := 0;
  lc text;
begin
  if jsonb_typeof(p_data) <> 'object' or jsonb_typeof(p_data -> 'boxes') <> 'array' then raise exception 'bad_backup'; end if;
  if jsonb_array_length(p_data -> 'boxes') > 20000 or jsonb_array_length(coalesce(p_data -> 'items', '[]')) > 100000 then
    raise exception 'bad_backup';
  end if;
  perform set_config('qrate.import', 'on', true);

  insert into public.households (name) values (trim(p_name)) returning id into h;
  insert into public.members (household_id, user_id, display_name, role, status)
  values (h, u, trim(p_display_name), 'admin', 'active');

  -- Etiketten mit altem Code; belegte Codes überspringen
  for r in select * from jsonb_array_elements(coalesce(p_data -> 'labels', '[]')) loop
    insert into public.labels (code, household_id, kind, number, status)
    values (r ->> 'code', h, r ->> 'kind', (r ->> 'number')::int, coalesce(r ->> 'status', 'free'))
    on conflict do nothing;
  end loop;

  -- Dinge: erst ohne Etikett und Ort, dann Etikett und Ort nachtragen
  for r in select * from jsonb_array_elements(p_data -> 'boxes') loop
    insert into public.boxes (household_id, name, type, note, created_at, checked_at)
    values (h, r ->> 'name', coalesce(r ->> 'type', 'box'), r ->> 'note',
      coalesce((r ->> 'created_at')::timestamptz, now()), (r ->> 'checked_at')::timestamptz)
    returning id into new_id;
    m_box := m_box || jsonb_build_object(r ->> 'id', new_id);
  end loop;
  for r in select * from jsonb_array_elements(p_data -> 'boxes') loop
    lc := r ->> 'label_code';
    if lc is not null then
      if exists (select 1 from public.labels l where l.code = lc and l.household_id = h) then
        update public.boxes set label_code = lc where id = (m_box ->> (r ->> 'id'))::uuid;
        update public.labels l set status = 'active' where l.code = lc;
      else
        skipped := skipped + 1;
      end if;
    end if;
    if r ->> 'parent_id' is not null and m_box ? (r ->> 'parent_id') then
      update public.boxes set parent_id = (m_box ->> (r ->> 'parent_id'))::uuid where id = (m_box ->> (r ->> 'id'))::uuid;
    end if;
  end loop;
  -- Etikett ohne Ding (in der Sicherung „in Benutzung“) wird wieder frei
  update public.labels l set status = 'free'
   where l.household_id = h and l.status = 'active' and not exists (select 1 from public.boxes b where b.label_code = l.code);

  -- Gegenstände (auch entnommene); Einzelstücke nehmen keine auf, dann landen sie beim übergeordneten Ding
  for r in select * from jsonb_array_elements(coalesce(p_data -> 'items', '[]')) loop
    if not m_box ? (r ->> 'box_id') then continue; end if;
    insert into public.items (box_id, name, qty, note, created_at, removed_at)
    values ((m_box ->> (r ->> 'box_id'))::uuid, r ->> 'name', coalesce((r ->> 'qty')::int, 1), r ->> 'note',
      coalesce((r ->> 'created_at')::timestamptz, now()), (r ->> 'removed_at')::timestamptz)
    returning id into new_id;
    m_item := m_item || jsonb_build_object(r ->> 'id', new_id);
  end loop;

  for r in select * from jsonb_array_elements(coalesce(p_data -> 'borrowers', '[]')) loop
    insert into public.borrowers (household_id, name, phone, created_at)
    values (h, r ->> 'name', r ->> 'phone', coalesce((r ->> 'created_at')::timestamptz, now()))
    returning id into new_id;
    m_person := m_person || jsonb_build_object(r ->> 'id', new_id);
  end loop;

  for r in select * from jsonb_array_elements(coalesce(p_data -> 'lendings', '[]')) loop
    if not m_box ? (r ->> 'box_id') then continue; end if;
    insert into public.lendings (box_id, borrower_id, lent_at, remind_at, returned_at, note)
    values ((m_box ->> (r ->> 'box_id'))::uuid, (m_person ->> (r ->> 'borrower_id'))::uuid,
      coalesce((r ->> 'lent_at')::timestamptz, now()), (r ->> 'remind_at')::date, (r ->> 'returned_at')::timestamptz, r ->> 'note');
  end loop;

  -- Käufe ohne Beleg; den Beleg trägt die App nach dem Hochladen ein
  for r in select * from jsonb_array_elements(coalesce(p_data -> 'purchases', '[]')) loop
    if r ->> 'box_id' is not null and not m_box ? (r ->> 'box_id') then continue; end if;
    if r ->> 'item_id' is not null and not m_item ? (r ->> 'item_id') then continue; end if;
    insert into public.purchases (box_id, item_id, bought_on, price, shop, serial, warranty_until)
    values ((m_box ->> (r ->> 'box_id'))::uuid, (m_item ->> (r ->> 'item_id'))::uuid, (r ->> 'bought_on')::date,
      (r ->> 'price')::numeric, r ->> 'shop', r ->> 'serial', (r ->> 'warranty_until')::date)
    returning id into new_id;
    m_buy := m_buy || jsonb_build_object(r ->> 'id', new_id);
  end loop;

  -- Verlauf: die Einträge vom Einspielen weg, die aus der Sicherung zurück (ohne Person)
  delete from public.events where household_id = h;
  for r in select * from jsonb_array_elements(coalesce(p_data -> 'events', '[]')) loop
    if r ->> 'box_id' is not null and not m_box ? (r ->> 'box_id') then continue; end if;
    insert into public.events (household_id, box_id, actor_id, action, detail, at)
    values (h, (m_box ->> (r ->> 'box_id'))::uuid, null, r ->> 'action',
      coalesce(r -> 'detail', '{}'::jsonb) - 'borrower' - 'item_id', coalesce((r ->> 'at')::timestamptz, now()));
  end loop;

  perform set_config('qrate.import', 'off', true);
  return jsonb_build_object('household_id', h, 'boxes', m_box, 'items', m_item, 'purchases', m_buy, 'skipped_labels', skipped);
end $$;

revoke execute on function public.import_household(jsonb, text, text), public.importing() from public, anon;
-- importing() läuft in Triggern mit den Rechten des Aufrufers, braucht also das Ausführungsrecht
grant execute on function public.import_household(jsonb, text, text), public.importing() to authenticated;
