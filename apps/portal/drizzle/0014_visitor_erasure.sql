-- Written by hand (drizzle-kit generate --custom).
--
-- Erasure asked by the visitor from the script (decision 0021, RFP 3.2). The
-- gateway cannot reach the web events, so it leaves a request here and the
-- rollup job, which can, erases the sessions and deletes the request.
--
-- A request holds the site and the visitor token of the day (decision 0018),
-- the same value Umami already stores in session.distinct_id until the day
-- ends. It holds no IP and no User-Agent.
CREATE TABLE "visitor_erasure_request" (
	"umami_website_id" uuid NOT NULL,
	"token" text NOT NULL,
	"day" date NOT NULL,
	CONSTRAINT "visitor_erasure_request_pk" PRIMARY KEY("umami_website_id","token"),
	CONSTRAINT "visitor_erasure_request_token" CHECK (length("token") BETWEEN 1 AND 64)
);
--> statement-breakpoint
REVOKE ALL ON "visitor_erasure_request" FROM PUBLIC;
--> statement-breakpoint
-- The gateway's only way in: it cannot read the table, and one call adds at
-- most one row. A repeated request and an unknown site add nothing. A site
-- that no longer accepts ingestion still counts: what it collected is kept for
-- days. The cap keeps a flood from growing the table; the job empties it on
-- every run.
CREATE FUNCTION visitor_erasure_enqueue(website uuid, visitor_token text, token_day date) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  INSERT INTO visitor_erasure_request (umami_website_id, token, day)
  SELECT website, visitor_token, token_day
  WHERE (SELECT count(*) FROM visitor_erasure_request) < 10000
    AND EXISTS (SELECT 1 FROM ingest_site i WHERE i.umami_website_id = website)
  ON CONFLICT DO NOTHING
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION visitor_erasure_enqueue(uuid, text, date) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION visitor_erasure_enqueue(uuid, text, date) TO stellytics_ingest;
--> statement-breakpoint
-- The gateway accepts an erasure request only from a page of the site itself,
-- so it needs the site's domain to compare with the Origin header. The new
-- column goes last, which keeps the view's privileges.
CREATE OR REPLACE VIEW "ingest_site" AS
SELECT
  s.umami_website_id,
  (s.archived_at IS NULL AND t.status = 'active') AS accepts_ingest,
  s.domain
FROM site s
JOIN tenant t ON t.id = s.tenant_id;
