-- FIX-28 (D2-17) / FR-22: the platform audit list filtered by bank AND action (audit_list() of
-- 005: `id < $before and tenant_id = $t and action = $a order by id desc limit $n`). With only
-- (tenant_id, id) and (action, id), the planner read every row of the bank (or of the action) and
-- sorted them: 164 ms for a 125,000-row bank at 2,500,000 rows (tests/load/explain.ts). This index
-- serves both filters and the keyset order from one range, O(limit) per page. Created on the
-- partitioned parent, so every partition, present and future (audit_partition_ensure), gets it.
create index audit_log_tenant_action_id_idx on audit_log (tenant_id, action, id);
