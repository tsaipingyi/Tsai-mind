-- 005_node_anchor: relative scheduling. A node can follow another node's due date at D-n
-- (offset_days = days before the anchor). Moving the anchor moves its followers; see core TreeStore.apply.
-- No foreign key on purpose: the anchor may be soft-deleted and restored, and a link to it should survive that.
alter table node add column anchor_id uuid;
alter table node add column offset_days integer check (offset_days between -3660 and 3660);
create index node_anchor_idx on node (anchor_id) where anchor_id is not null;
