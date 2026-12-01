-- T-26 (A-05, FR-23 review of T-24): the scheduled retention purge, run by the owner job only.
--
-- 1. tenants.contract_ended_at: when the bank's contract ended (set by the platform operator as the
--    owner; an admin screen for it is out of scope). tenants.purged_at: when the job erased it.
-- 2. users.purged_at: the retention erasure of one bank user (any bank role). Like the FR-23
--    erasure it keeps the row and its id (results, certificates) but no identity. The check now
--    also admits a non-trainee row once purged; an FR-23 erasure is still trainee-only and no path
--    can enable, renumber or re-role an erased trainee.
-- 3. ops_purge delete policies for the owner job's direct session (ops_session(), 023) on the
--    tables it purges across banks; per-bank work runs under that bank's app.tenant_id instead.
-- 4. ops_purge_bank(): erases one bank whose contract ended at least 12 months ago and that is
--    disabled; null when it does not qualify (active, no end date, too recent, already purged).

alter table tenants add column contract_ended_at timestamptz, add column purged_at timestamptz;
create index tenants_contract_ended_idx on tenants (contract_ended_at) where purged_at is null;

alter table users add column purged_at timestamptz;
alter table users drop constraint users_anonymized_check;
alter table users add constraint users_anonymized_check check (
  anonymized_at is null
  or (not active and employee_no is null and (role = 'trainee' or purged_at is not null)));
alter table users add constraint users_purged_check check (purged_at is null or anonymized_at is not null);

create policy ops_purge on otp_challenges for delete to beh_owner using (ops_session());
create policy ops_purge on otp_verify_hits for delete to beh_owner using (ops_session());
create policy ops_purge on certificates for delete to beh_owner using (ops_session());
create index certificates_issued_idx on certificates (issued_at);

create function ops_purge_bank(p_bank uuid, p_now timestamptz) returns int
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  t tenants%rowtype;
  v_n int;
begin
  -- Evaluated live, not through ops_session() (immutable, folded into cached plans).
  if not (session_user = current_user and coalesce(current_setting('app.ops', true), '') = 'on') then
    raise exception 'owner job session required' using errcode = '42501';
  end if;
  perform set_config('app.tenant_id', p_bank::text, true);
  select * into t from tenants where id = p_bank for update;
  if not found or t.active or t.purged_at is not null or t.contract_ended_at is null
     or t.contract_ended_at > p_now - interval '12 months' then
    perform set_config('app.tenant_id', '', true);
    return null;
  end if;
  delete from imports where tenant_id = p_bank; -- import_rows cascade
  delete from sessions where tenant_id = p_bank;
  delete from privacy_acks where tenant_id = p_bank;
  delete from vocab_boxes where tenant_id = p_bank;
  delete from scenario_run_picks where tenant_id = p_bank;
  delete from scenario_runs r where r.tenant_id = p_bank
    and not exists (select 1 from scenario_attempts a where a.run_id = r.id);
  delete from branch_managers where tenant_id = p_bank;
  update users set full_name = case when role = 'trainee' then 'متدرب محذوف' else 'مستخدم محذوف' end,
                   email = 'deleted-' || id || '@invalid', employee_no = null, active = false,
                   anonymized_at = coalesce(anonymized_at, p_now), purged_at = p_now
    where tenant_id = p_bank and purged_at is null;
  get diagnostics v_n = row_count;
  update tenants set purged_at = p_now where id = p_bank;
  insert into audit_log (tenant_id, action, target, meta)
    values (p_bank, 'ops.purge.bank', 'tenant:' || p_bank, jsonb_build_object('users', v_n));
  perform set_config('app.tenant_id', '', true);
  return v_n;
end $$;

revoke all on function ops_purge_bank(uuid, timestamptz) from public;
