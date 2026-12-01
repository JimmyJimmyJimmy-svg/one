-- Record moves (contract 1.3.0 flows, admin Business health): every state change of an invoice, expense, time-off
-- request or timesheet, including backward moves, repeats (an invoice sent again) and handoffs (the approver changes
-- because a person's manager changed). Written by triggers, so every path (forms, API, agents, payments, voids,
-- imports, scripts) is recorded the same way. History starts when this migration is applied; nothing is backfilled.
-- State keys are the flow keys ERP declares in src/flows/index.ts (not the raw status codes).
create table if not exists one_erp.record_moves (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references one.workspaces(id) on delete cascade,
  record_type text not null check (record_type in ('erp.invoice','erp.expense','erp.timeoff','erp.timesheet')),
  record_id uuid not null,
  from_state text,                                       -- null = the record was created
  to_state text not null,
  at timestamptz not null default clock_timestamp(),
  owner_from uuid,
  owner_to uuid,
  amount bigint                                          -- base currency, minor units (invoices, expenses)
);
create index if not exists record_moves_at on one_erp.record_moves (workspace_id, at desc);
create index if not exists record_moves_record on one_erp.record_moves (workspace_id, record_type, record_id, at desc);
select one.harden('one_erp', 'record_moves');
-- Moves are history: the app may add them, never change or remove them (workspace deletion still cascades).
revoke update, delete on one_erp.record_moves from one_app;

-- Demo seeding may date moves in the past (set_config('one_erp.move_at', <iso>, true) inside its transaction).
create or replace function one_erp.move_time() returns timestamptz language sql stable as $$
  select coalesce(nullif(current_setting('one_erp.move_at', true), '')::timestamptz, clock_timestamp())
$$;

create or replace function one_erp.add_move(p_ws uuid, p_type text, p_id uuid, p_from text, p_to text, p_owner_from uuid, p_owner_to uuid, p_amount bigint)
returns void language sql as $$
  insert into one_erp.record_moves (workspace_id, record_type, record_id, from_state, to_state, at, owner_from, owner_to, amount)
  values (p_ws, p_type, p_id, p_from, p_to, one_erp.move_time(), p_owner_from, p_owner_to, p_amount)
$$;

-- ───────── invoices (not credit notes) ─────────
create or replace function one_erp.invoice_state(s text) returns text language sql immutable as $$
  select case s when 'draft' then 'draft' when 'issued' then 'issued' when 'partially_paid' then 'partly_paid'
    when 'paid' then 'paid' when 'void' then 'void' end
$$;

create or replace function one_erp.invoice_moves() returns trigger language plpgsql as $$
declare f text; t text;
begin
  if new.kind <> 'invoice' then return new; end if;
  t := one_erp.invoice_state(new.status);
  if tg_op = 'INSERT' then
    perform one_erp.add_move(new.workspace_id, 'erp.invoice', new.id, null, t, null, new.created_by, new.base_total);
    return new;
  end if;
  f := one_erp.invoice_state(old.status);
  if f is distinct from t then
    perform one_erp.add_move(new.workspace_id, 'erp.invoice', new.id, f, t, old.created_by, new.created_by, new.base_total);
  elsif old.sent_at is not null and new.sent_at is distinct from old.sent_at and t in ('issued','partly_paid') then
    -- sent again by a person (the first send only sets sent_at; automatic reminders do not touch it)
    perform one_erp.add_move(new.workspace_id, 'erp.invoice', new.id, f, t, old.created_by, new.created_by, new.base_total);
  end if;
  return new;
end $$;
drop trigger if exists invoices_moves on one_erp.invoices;
create trigger invoices_moves after insert or update of status, sent_at on one_erp.invoices
  for each row execute function one_erp.invoice_moves();

-- ───────── expenses and bills ─────────
-- approve posts at once (approved -> posted in one transaction): both are "To pay".
create or replace function one_erp.expense_state(s text) returns text language sql immutable as $$
  select case s when 'draft' then 'draft' when 'submitted' then 'submitted' when 'approved' then 'to_pay'
    when 'posted' then 'to_pay' when 'paid' then 'paid' when 'rejected' then 'rejected' when 'void' then 'void' end
$$;

create or replace function one_erp.expense_moves() returns trigger language plpgsql as $$
declare f text; t text;
begin
  t := one_erp.expense_state(new.status);
  if tg_op = 'INSERT' then
    perform one_erp.add_move(new.workspace_id, 'erp.expense', new.id, null, t, null, coalesce(new.submitted_by, new.created_by), new.base_total);
    return new;
  end if;
  f := one_erp.expense_state(old.status);
  if f is distinct from t then
    perform one_erp.add_move(new.workspace_id, 'erp.expense', new.id, f, t,
      coalesce(old.submitted_by, old.created_by), coalesce(new.submitted_by, new.created_by), new.base_total);
  end if;
  return new;
end $$;
drop trigger if exists expenses_moves on one_erp.expenses;
create trigger expenses_moves after insert or update of status on one_erp.expenses
  for each row execute function one_erp.expense_moves();

-- ───────── time off and timesheets: owner = the person's manager (who approves) ─────────
create or replace function one_erp.manager_principal(p_person uuid) returns uuid language sql stable as $$
  select m.principal_id from one_erp.people p join one_erp.people m on m.id = p.manager_id where p.id = p_person
$$;

create or replace function one_erp.timeoff_moves() returns trigger language plpgsql as $$
declare o uuid := one_erp.manager_principal(new.person_id);
begin
  if tg_op = 'INSERT' then
    perform one_erp.add_move(new.workspace_id, 'erp.timeoff', new.id, null, new.status, null, o, null);
  elsif old.status is distinct from new.status then
    perform one_erp.add_move(new.workspace_id, 'erp.timeoff', new.id, old.status, new.status, o, o, null);
  end if;
  return new;
end $$;
drop trigger if exists timeoff_moves on one_erp.timeoff_requests;
create trigger timeoff_moves after insert or update of status on one_erp.timeoff_requests
  for each row execute function one_erp.timeoff_moves();

create or replace function one_erp.timesheet_moves() returns trigger language plpgsql as $$
declare o uuid := one_erp.manager_principal(new.person_id);
begin
  if tg_op = 'INSERT' then
    perform one_erp.add_move(new.workspace_id, 'erp.timesheet', new.id, null, new.status, null, o, null);
  elsif old.status is distinct from new.status then
    perform one_erp.add_move(new.workspace_id, 'erp.timesheet', new.id, old.status, new.status, o, o, null);
  end if;
  return new;
end $$;
drop trigger if exists timesheet_moves on one_erp.timesheets;
create trigger timesheet_moves after insert or update of status on one_erp.timesheets
  for each row execute function one_erp.timesheet_moves();

-- A manager change hands the person's waiting requests to the new approver (state unchanged, owner changes).
create or replace function one_erp.manager_moves() returns trigger language plpgsql as $$
declare o_from uuid; o_to uuid;
begin
  if old.manager_id is not distinct from new.manager_id then return new; end if;
  select principal_id into o_from from one_erp.people where id = old.manager_id;
  select principal_id into o_to from one_erp.people where id = new.manager_id;
  if o_from is not distinct from o_to then return new; end if;
  insert into one_erp.record_moves (workspace_id, record_type, record_id, from_state, to_state, at, owner_from, owner_to)
    select new.workspace_id, 'erp.timeoff', r.id, r.status, r.status, one_erp.move_time(), o_from, o_to
    from one_erp.timeoff_requests r where r.workspace_id = new.workspace_id and r.person_id = new.id and r.status = 'pending';
  insert into one_erp.record_moves (workspace_id, record_type, record_id, from_state, to_state, at, owner_from, owner_to)
    select new.workspace_id, 'erp.timesheet', t.id, t.status, t.status, one_erp.move_time(), o_from, o_to
    from one_erp.timesheets t where t.workspace_id = new.workspace_id and t.person_id = new.id and t.status = 'submitted';
  return new;
end $$;
drop trigger if exists people_manager_moves on one_erp.people;
create trigger people_manager_moves after update of manager_id on one_erp.people
  for each row execute function one_erp.manager_moves();

revoke all on function one_erp.move_time(), one_erp.add_move(uuid, text, uuid, text, text, uuid, uuid, bigint),
  one_erp.invoice_state(text), one_erp.expense_state(text), one_erp.manager_principal(uuid) from public, anon, authenticated;
grant execute on function one_erp.move_time(), one_erp.add_move(uuid, text, uuid, text, text, uuid, uuid, bigint),
  one_erp.invoice_state(text), one_erp.expense_state(text), one_erp.manager_principal(uuid) to one_app;
