-- 0003: discovery labels on memory entries (M4 integration fix).
-- SDKs send discovery labels as memory_labels {key: value}; predicates
-- address them as label:<k> (TS) / labels.<k> (Py). Security labels stay
-- in the existing labels TEXT[] column.
ALTER TABLE "arp_memory_entries"
  ADD COLUMN IF NOT EXISTS "memory_labels" jsonb NOT NULL DEFAULT '{}'::jsonb;
