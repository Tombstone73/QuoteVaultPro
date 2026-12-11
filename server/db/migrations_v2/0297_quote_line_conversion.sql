-- The write is serialized by the existing quote conversion row lock.
-- Keep lineage even if order lines are edited or the destination is removed.
ALTER TABLE quotes ADD COLUMN IF NOT EXISTS conversion_manifest jsonb;
