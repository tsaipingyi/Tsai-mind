-- 006_node_sheet: the goal sheet of a node. 完成标准 and 现状 (with the time it was written), the
-- 现在该做 / 常驻目标 flags, deliverable links ([{title, href}]) and KPIs ([{id, name, unit, target, value,
-- updatedAt, history}]). Shapes and limits live in packages/core (types.ts, store.ts validatePatch).
alter table node add column done_criteria text not null default '';
alter table node add column current_state text not null default '';
alter table node add column current_state_at timestamptz;
alter table node add column focus boolean not null default false;
alter table node add column standing boolean not null default false;
alter table node add column links jsonb not null default '[]';
alter table node add column metrics jsonb not null default '[]';
create index node_focus_idx on node (project_id) where focus and deleted_at is null;
