-- Written by hand (drizzle-kit generate --custom).
--
-- The hourly and daily API metrics no longer expire: they are counts with no
-- personal data, and they stay until the project is erased (RFP 3.3: at least
-- 24 months, "preferably longer"). Only the per-minute points keep their
-- retention of 35 days after the end of the month. The rest of the function is
-- the same as in 0005; its privileges are kept by CREATE OR REPLACE.
CREATE OR REPLACE FUNCTION api_metric_drop_partitions(at timestamptz DEFAULT now()) RETURNS SETOF text
LANGUAGE plpgsql AS $$
DECLARE
  r record;
  hi timestamptz;
BEGIN
  FOR r IN
    SELECT c.relname AS child
    FROM pg_inherits i
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE p.relname = 'api_metric_1m'
      AND c.relname ~ '_p[0-9]{6}$'
    ORDER BY c.relname
  LOOP
    hi := (to_date(right(r.child, 6), 'YYYYMM') + interval '1 month')::timestamp AT TIME ZONE 'UTC';
    IF hi <= at - interval '35 days' THEN
      EXECUTE format('DROP TABLE %I', r.child);
      RETURN NEXT r.child;
    END IF;
  END LOOP;
END
$$;
