-- T-15/T-16 review (FR-07, PDPL minimisation): preview rows hold personal data and must not
-- outlive their hour. Each bank's own requests already expire its lapsed previews (app code);
-- this adds a bounded sweep any bank's request runs, so a bank that never comes back still loses
-- its stale rows, and an upload order (seq) for the cap of 3 pending previews per bank.

-- Upload order within a bank (created_at can tie: one transaction clock per request).
alter table imports add column seq bigint generated always as identity;

-- Lapsed pending previews of every bank, oldest first: O(log n + k) for the sweep.
create index imports_lapsed_idx on imports (expires_at) where status = 'pending';

-- The sweep alone may list pending previews across banks (ids and banks only), behind a
-- function-scoped flag on this one table, as platform_reader (011) does for tenants.
create policy import_sweep on imports for select to beh_owner
  using (current_setting('app.import_sweep', true) = 'on');

-- Expires at most p_limit (1–100) lapsed previews of any bank, oldest first, and deletes their
-- rows; returns how many. Each one is changed under its own bank's app.tenant_id, so the ordinary
-- tenant_isolation policies still scope the writes; the status is re-checked by the UPDATE, so a
-- preview committed meanwhile (its commit holds the row lock) is left alone. The caller's bank
-- setting is restored. O(log n + k · r) for k previews of r rows.
create function imports_sweep(p_now timestamptz, p_limit int) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  v_ids uuid[];
  v_banks uuid[];
  v_done int := 0;
begin
  if p_limit is null or p_limit not between 1 and 100 then
    raise exception 'sweep limit out of range' using errcode = '22023';
  end if;
  perform set_config('app.import_sweep', 'on', true);
  select coalesce(array_agg(s.id order by s.expires_at), '{}'),
         coalesce(array_agg(s.tenant_id order by s.expires_at), '{}')
    into v_ids, v_banks
    from (select i.id, i.tenant_id, i.expires_at from imports i
          where i.status = 'pending' and i.expires_at <= p_now
          order by i.expires_at limit p_limit) s;
  perform set_config('app.import_sweep', '', true);
  for k in 1 .. cardinality(v_ids) loop
    perform set_config('app.tenant_id', v_banks[k]::text, true);
    update imports set status = 'expired'
      where id = v_ids[k] and status = 'pending' and expires_at <= p_now;
    if found then
      delete from import_rows where import_id = v_ids[k];
      v_done := v_done + 1;
    end if;
  end loop;
  perform set_config('app.tenant_id', v_tenant, true);
  return v_done;
end $$;
revoke all on function imports_sweep(timestamptz, int) from public;
grant execute on function imports_sweep(timestamptz, int) to beh_app;
