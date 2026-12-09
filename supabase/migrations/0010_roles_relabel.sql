-- QRate 0010: Befunde aus dem Code-Review vom 2026-12-09.
-- 1. Admin ernennen und zurückstufen (bisher blieb der Gründer für immer der einzige Admin).
-- 2. Selbst austreten (bisher nur über einen Admin).
-- 3. Neues Etikett für ein Ding (nach dem Sperren blieb es ohne Etikett).
-- 4. Typwechsel zu Ort oder Möbel nicht, solange das Ding verliehen ist (die Ausleihe wäre sonst unsichtbar).
--    Entnommene Gegenstände verhindern den Wechsel zum Einzelstück nicht mehr.
-- 5. Entnahmezeit setzt der Server.
-- 6. Wird ein Ding gelöscht, ist sein Etikett wieder frei.

-- ---------- 1. Rolle ändern ----------
create or replace function public.set_member_role(p_member uuid, p_role text)
returns void language plpgsql security definer set search_path = '' as $$
declare m public.members; admins int;
begin
  perform public.require_user();
  select * into m from public.members where id = p_member for update;
  if not found or not public.is_admin(m.household_id) then raise exception 'admin_only'; end if;
  if p_role not in ('admin', 'member') then raise exception 'bad_request'; end if;
  if m.status <> 'active' then raise exception 'bad_request'; end if;
  if m.role = 'admin' and p_role <> 'admin' then
    select count(*) into admins from public.members
    where household_id = m.household_id and role = 'admin' and status = 'active';
    if admins <= 1 then raise exception 'last_admin'; end if;
  end if;
  update public.members set role = p_role where id = p_member;
end $$;

-- ---------- 2. Austreten ----------
-- Der letzte Admin kann nicht gehen, solange noch andere Mitglieder da sind. Ist er allein, darf er gehen;
-- der Haushalt bleibt dann ohne Mitglieder liegen (Daten werden nicht gelöscht).
create or replace function public.leave_household(p_household uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare u uuid := public.require_user(); m public.members; admins int; others int;
begin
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

-- ---------- 3. Neues Etikett ----------
-- Freies Etikett desselben Haushalts an ein Ding. Hat das Ding noch ein Etikett, wird das alte gesperrt;
-- das darf wie block_label nur ein Admin. Ein Ding ohne Etikett darf jedes Mitglied neu bekleben.
create or replace function public.relabel(p_id uuid, p_code text)
returns void language plpgsql security definer set search_path = '' as $$
declare b public.boxes; l public.labels;
begin
  perform public.require_user();
  select * into b from public.boxes where id = p_id for update;
  if not found or b.household_id not in (select public.my_households()) then raise exception 'no_access'; end if;
  select * into l from public.labels where code = p_code for update;
  if not found or l.household_id <> b.household_id then raise exception 'no_access'; end if;
  if l.status <> 'free' then raise exception 'label_taken'; end if;
  if b.label_code is not null then
    if not public.is_admin(b.household_id) then raise exception 'admin_only'; end if;
    update public.labels set status = 'blocked' where code = b.label_code;
  end if;
  update public.boxes set label_code = l.code where id = p_id;
  update public.labels set status = 'active' where code = l.code;
  insert into public.events (household_id, box_id, actor_id, action, detail)
  values (b.household_id, b.id, auth.uid(), 'box_relabeled', jsonb_build_object('kind', l.kind, 'number', l.number));
end $$;

-- ---------- 4. Typ ändern ----------
create or replace function public.change_type(p_id uuid, p_type text)
returns void language plpgsql security definer set search_path = '' as $$
declare b public.boxes;
begin
  perform public.require_user();
  select * into b from public.boxes where id = p_id for update;
  if not found or b.household_id not in (select public.my_households()) then raise exception 'no_access'; end if;
  if public.thing_group(p_type) is null then raise exception 'bad_request'; end if;
  if public.thing_group(p_type) = 'place'
     and exists (select 1 from public.lendings l where l.box_id = p_id and l.returned_at is null) then
    raise exception 'lent_out';
  end if;
  if public.thing_group(p_type) = 'single' and (
    exists (select 1 from public.items i where i.box_id = p_id and i.removed_at is null)
    or exists (select 1 from public.boxes c where c.parent_id = p_id)
  ) then
    if b.parent_id is null then raise exception 'type_needs_parent'; end if;
    update public.items set box_id = b.parent_id where box_id = p_id;
    update public.boxes set parent_id = b.parent_id where parent_id = p_id;
  end if;
  update public.boxes set type = p_type where id = p_id;
end $$;

-- ---------- 5. Entnahmezeit vom Server ----------
create or replace function public.items_before_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.household_id <> old.household_id or new.created_by <> old.created_by then
    raise exception 'Haushalt und Ersteller eines Gegenstands sind fest';
  end if;
  if new.box_id <> old.box_id and not exists (
    select 1 from public.boxes b where b.id = new.box_id and b.household_id = old.household_id
  ) then
    raise exception 'Ort gehört nicht zum Haushalt';
  end if;
  if new.box_id <> old.box_id and (select public.thing_group(b.type) from public.boxes b where b.id = new.box_id) = 'single' then
    raise exception 'parent_single';
  end if;
  if new.removed_at is not null and old.removed_at is null then
    new.removed_at := now();
    new.removed_by := auth.uid();
  elsif new.removed_at is not null then
    new.removed_at := old.removed_at; -- schon entnommen: Zeit bleibt
  end if;
  if new.removed_at is null then new.removed_by := null; end if;
  new.updated_at := now();
  return new;
end $$;

-- ---------- 6. Ding gelöscht: Etikett wieder frei ----------
create or replace function public.boxes_after_delete()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.label_code is not null then
    update public.labels set status = 'free' where code = old.label_code and status = 'active';
  end if;
  return old;
end $$;
create trigger boxes_after_delete after delete on public.boxes
  for each row execute function public.boxes_after_delete();

-- ---------- Rechte ----------
revoke execute on function public.set_member_role(uuid, text), public.leave_household(uuid), public.relabel(uuid, text),
  public.boxes_after_delete() from public, anon;
grant execute on function public.set_member_role(uuid, text), public.leave_household(uuid), public.relabel(uuid, text)
  to authenticated;
