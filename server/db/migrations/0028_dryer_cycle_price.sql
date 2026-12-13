ALTER TABLE "dryer_cycles" ADD COLUMN "price" double precision;--> statement-breakpoint
-- Runs booked before: the price over each run from the stored prices, weighed by the minutes in each slot (only where every slot has a price)
UPDATE "dryer_cycles" c SET "price" = x.price
FROM (
	SELECT c2.id,
		SUM(p.total * EXTRACT(EPOCH FROM LEAST(c2.ended_at, p.slot_start + make_interval(mins => p.slot_minutes)) - GREATEST(c2.started_at, p.slot_start)))
			/ EXTRACT(EPOCH FROM c2.ended_at - c2.started_at) AS price,
		SUM(EXTRACT(EPOCH FROM LEAST(c2.ended_at, p.slot_start + make_interval(mins => p.slot_minutes)) - GREATEST(c2.started_at, p.slot_start))) AS covered,
		EXTRACT(EPOCH FROM c2.ended_at - c2.started_at) AS total
	FROM "dryer_cycles" c2
	JOIN "prices" p ON p.site_id = c2.site_id AND p.slot_start < c2.ended_at AND p.slot_start + make_interval(mins => p.slot_minutes) > c2.started_at
	WHERE c2.ended_at > c2.started_at
	GROUP BY c2.id
) x
WHERE c.id = x.id AND x.covered >= x.total - 1;
