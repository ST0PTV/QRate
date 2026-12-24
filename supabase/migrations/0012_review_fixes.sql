-- QRate 0012: Befunde aus dem zweiten Code-Review vom 2026-12-24.
-- 1. Rollen, Entfernen und Austreten nacheinander statt gleichzeitig: Zwei Admins konnten sich im selben Moment
--    gegenseitig zurückstufen oder zusammen austreten, danach hatte der Haushalt keinen Admin mehr.
-- 2. Eine Einladung gilt nur, solange die Person, die sie erzeugt hat, noch Admin ist.
-- 3. Einspielen: Etiketten aus einem Haushalt ohne Mitglieder werden übernommen (sonst sind sie nach
--    „Haushalt verlassen“ für immer gesperrt), kaputte Dateien melden bad_backup, große Sicherungen laufen schneller.

-- ---------- 1. Mitglieder: Sperre pro Haushalt ----------
-- Erst prüfen (Fremde sperren nichts), dann den Haushalt sperren, dann mit frischem Stand noch einmal prüfen.
create or replace function public.set_member_role(p_member uuid, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
declare m public.members; admins int;
begin
  perform public.require_user();
  select * into m from public.members where id = p_member;
  if not found or not public.is_admin(m.household_id) then raise exception 'admin_only'; end if;
  perform 1 from public.households where id = m.household_id for update;
  select * into m from public.members where id = p_member for update;
  if not found or not public.is_admin(m.household_id) then raise exception 'admin_only'; end if;
  if p_role is null or p_role not in ('admin', 'member') then raise exception 'bad_request'; end if;
  if m.status <> 'active' then raise exception 'bad_request'; end if;
  if m.role = 'admin' and p_role <> 'admin' then
    select count(*) into admins from public.members
    where household_id = m.household_id and role = 'admin' and status = 'active';
    if admins <= 1 then raise exception 'last_admin'; end if;
  end if;
  update public.members set role = p_role where id = p_member;
end $$;

create or replace function public.set_member_status(p_member uuid, p_action text)
returns void language plpgsql security definer set search_path = '' as $$
declare m public.members; admins int;
begin
  perform public.require_user();
  select * into m from public.members where id = p_member;
  if not found or not public.is_admin(m.household_id) then raise exception 'admin_only'; end if;
  perform 1 from public.households where id = m.household_id for update;
  select * into m from public.members where id = p_member for update;
  if not found or not public.is_admin(m.household_id) then raise exception 'admin_only'; end if;
  if p_action = 'approve' then
    update public.members set status = 'active' where id = p_member;
  elsif p_action = 'remove' then
    select count(*) into admins from public.members
    where household_id = m.household_id and role = 'admin' and status = 'active';
    if m.role = 'admin' and admins <= 1 then raise exception 'last_admin'; end if;
    delete from public.members where id = p_member;
  else
    raise exception 'bad_action';
  end if;
end $$;

create or replace function public.leave_household(p_household uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid := public.require_user(); m public.members; admins int; others int;
begin
  if not exists (select 1 from public.members where household_id = p_household and user_id = u) then
    raise exception 'no_access';
  end if;
  perform 1 from public.households where id = p_household for update;
  select * into m from public.members where household_id = p_household and user_id = u for update;
  if not found then raise exception 'no_access'; end if;
  if m.role = 'admin' and m.status = 'active' then
    select count(*) into admins from public.members
    where household_id = p_household and role = 'admin' and status = 'active';
    select count(*) into others from public.members
    where household_id = p_household and user_id <> u;
    if admins <= 1 and others > 0 then raise exception 'last_admin'; end if;
  end if;
  delete from public.members where id = m.id;
end $$;

-- ---------- 2. Einladung nur von aktuellen Admins ----------
create or replace function public.accept_invite(p_token text, p_display_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid := public.require_user(); inv public.invites; hname text;
begin
  select * into inv from public.invites where token = upper(trim(p_token)) for update;
  if not found or inv.used_at is not null or inv.expires_at < now() then
    raise exception 'invite_invalid';
  end if;
  -- Gleiche Sperre wie beim Austreten: sonst tritt jemand bei, während der letzte Admin geht
  select name into hname from public.households where id = inv.household_id for update;
  if not exists (
    select 1 from public.members m
    where m.household_id = inv.household_id and m.user_id = inv.created_by and m.role = 'admin' and m.status = 'active'
  ) then
    raise exception 'invite_invalid';
  end if;
  update public.invites set used_by = u, used_at = now() where token = inv.token;
  insert into public.members (household_id, user_id, display_name, role, status)
  values (inv.household_id, u, trim(p_display_name), 'member', 'pending')
  on conflict (household_id, user_id) do nothing;
  return jsonb_build_object('household_id', inv.household_id, 'household_name', hname);
end $$;

-- ---------- 3. Sicherung einspielen ----------
-- Neue IDs für alle Zeilen auf einmal: alte ID → neue ID. Eine Tabelle, die in der Datei fehlt, ergibt {}.
create or replace function public.import_ids(p_rows jsonb)
returns jsonb language sql volatile set search_path = '' as $$
  select coalesce(jsonb_object_agg(x ->> 'id', gen_random_uuid()), '{}'::jsonb)
  from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) x
$$;

create or replace function public.import_household(p_data jsonb, p_name text, p_display_name text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u uuid := public.require_user();
  h uuid;
  r jsonb;
  t text;
  why text;
  m_box jsonb; m_item jsonb; m_person jsonb; m_buy jsonb;
  skipped int := 0;
  lc text;
begin
  if coalesce(trim(p_name), '') = '' or coalesce(trim(p_display_name), '') = '' then raise exception 'name_required'; end if;
  if jsonb_typeof(p_data) is distinct from 'object' or jsonb_typeof(p_data -> 'boxes') is distinct from 'array' then
    raise exception 'bad_backup';
  end if;
  foreach t in array array['labels', 'items', 'events', 'borrowers', 'lendings', 'purchases'] loop
    if p_data ? t and jsonb_typeof(p_data -> t) <> 'array' then raise exception 'bad_backup'; end if;
    if jsonb_array_length(coalesce(p_data -> t, '[]')) > 100000 then raise exception 'bad_backup'; end if;
  end loop;
  if jsonb_array_length(p_data -> 'boxes') > 20000 or jsonb_array_length(coalesce(p_data -> 'labels', '[]')) > 20000 then
    raise exception 'bad_backup';
  end if;

  -- Ab hier stammt jeder Fehler aus dem Inhalt der Datei. Der Block nimmt dann alles zurück.
  begin
    perform set_config('qrate.import', 'on', true);

    m_box := public.import_ids(p_data -> 'boxes');
    m_item := public.import_ids(p_data -> 'items');
    m_person := public.import_ids(p_data -> 'borrowers');
    m_buy := public.import_ids(p_data -> 'purchases');

    insert into public.households (name) values (trim(p_name)) returning id into h;
    insert into public.members (household_id, user_id, display_name, role, status)
    values (h, u, trim(p_display_name), 'admin', 'active');

    -- Etiketten eines Haushalts, aus dem alle ausgetreten sind, gehören niemandem mehr: für diese Sicherung freigeben
    delete from public.labels l
     where l.code in (select x ->> 'code' from jsonb_array_elements(coalesce(p_data -> 'labels', '[]')) x)
       and not exists (select 1 from public.members m where m.household_id = l.household_id);

    -- Etiketten mit altem Code; belegte Codes überspringen
    for r in select * from jsonb_array_elements(coalesce(p_data -> 'labels', '[]')) loop
      insert into public.labels (code, household_id, kind, number, status)
      values (r ->> 'code', h, r ->> 'kind', (r ->> 'number')::int, coalesce(r ->> 'status', 'free'))
      on conflict do nothing;
    end loop;

    -- Dinge: erst ohne Etikett und Ort, dann Etikett und Ort nachtragen
    for r in select * from jsonb_array_elements(p_data -> 'boxes') loop
      insert into public.boxes (id, household_id, name, type, note, created_at, checked_at)
      values ((m_box ->> (r ->> 'id'))::uuid, h, r ->> 'name', coalesce(r ->> 'type', 'box'), r ->> 'note',
        coalesce((r ->> 'created_at')::timestamptz, now()), (r ->> 'checked_at')::timestamptz);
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

    -- Gegenstände, auch entnommene
    for r in select * from jsonb_array_elements(coalesce(p_data -> 'items', '[]')) loop
      if not m_box ? coalesce(r ->> 'box_id', '') then m_item := m_item - (r ->> 'id'); continue; end if;
      insert into public.items (id, box_id, name, qty, note, created_at, removed_at)
      values ((m_item ->> (r ->> 'id'))::uuid, (m_box ->> (r ->> 'box_id'))::uuid, r ->> 'name', coalesce((r ->> 'qty')::int, 1), r ->> 'note',
        coalesce((r ->> 'created_at')::timestamptz, now()), (r ->> 'removed_at')::timestamptz);
    end loop;

    for r in select * from jsonb_array_elements(coalesce(p_data -> 'borrowers', '[]')) loop
      insert into public.borrowers (id, household_id, name, phone, created_at)
      values ((m_person ->> (r ->> 'id'))::uuid, h, r ->> 'name', r ->> 'phone', coalesce((r ->> 'created_at')::timestamptz, now()));
    end loop;

    for r in select * from jsonb_array_elements(coalesce(p_data -> 'lendings', '[]')) loop
      if not m_box ? coalesce(r ->> 'box_id', '') then continue; end if;
      insert into public.lendings (box_id, borrower_id, lent_at, remind_at, returned_at, note)
      values ((m_box ->> (r ->> 'box_id'))::uuid, (m_person ->> (r ->> 'borrower_id'))::uuid,
        coalesce((r ->> 'lent_at')::timestamptz, now()), (r ->> 'remind_at')::date, (r ->> 'returned_at')::timestamptz, r ->> 'note');
    end loop;

    -- Käufe ohne Beleg; den Beleg trägt die App nach dem Hochladen ein
    for r in select * from jsonb_array_elements(coalesce(p_data -> 'purchases', '[]')) loop
      if (r ->> 'box_id' is not null and not m_box ? (r ->> 'box_id'))
         or (r ->> 'item_id' is not null and not m_item ? (r ->> 'item_id')) then
        m_buy := m_buy - (r ->> 'id');
        continue;
      end if;
      insert into public.purchases (id, box_id, item_id, bought_on, price, shop, serial, warranty_until)
      values ((m_buy ->> (r ->> 'id'))::uuid, (m_box ->> (r ->> 'box_id'))::uuid, (m_item ->> (r ->> 'item_id'))::uuid,
        (r ->> 'bought_on')::date, (r ->> 'price')::numeric, r ->> 'shop', r ->> 'serial', (r ->> 'warranty_until')::date);
    end loop;

    -- Verlauf: die Einträge vom Einspielen weg, die aus der Sicherung zurück (ohne Person)
    delete from public.events where household_id = h;
    insert into public.events (household_id, box_id, actor_id, action, detail, at)
    select h, (m_box ->> (x ->> 'box_id'))::uuid, null, x ->> 'action',
      coalesce(x -> 'detail', '{}'::jsonb) - 'borrower' - 'item_id', coalesce((x ->> 'at')::timestamptz, now())
    from jsonb_array_elements(coalesce(p_data -> 'events', '[]')) x
    where x ->> 'box_id' is null or m_box ? (x ->> 'box_id');

    perform set_config('qrate.import', 'off', true);
  exception when data_exception or integrity_constraint_violation or raise_exception then
    get stacked diagnostics why = message_text;
    raise exception 'bad_backup' using detail = why;
  end;
  return jsonb_build_object('household_id', h, 'boxes', m_box, 'items', m_item, 'purchases', m_buy, 'skipped_labels', skipped);
end $$;

-- ---------- Rechte ----------
-- Die übrigen Funktionen behalten ihre Rechte; import_ids läuft nur innerhalb von import_household
revoke execute on function public.import_ids(jsonb) from public, anon, authenticated;
