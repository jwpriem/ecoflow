CREATE TABLE "dryer_cycles" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"appliance_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"program" text,
	"kwh" double precision,
	"completed" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
ALTER TABLE "push_subscriptions" ALTER COLUMN "topics" SET DEFAULT '["plan","prices","errors","daily","doorbell","appliance"]'::jsonb;--> statement-breakpoint
ALTER TABLE "dryer_cycles" ADD CONSTRAINT "dryer_cycles_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dryer_cycles_site_ended" ON "dryer_cycles" USING btree ("site_id","ended_at");--> statement-breakpoint
-- A finished dryer is worth a notification by default: devices that already had notifications on get it too (only experimental households ever receive it)
UPDATE "push_subscriptions" SET "topics" = "topics" || '["appliance"]'::jsonb WHERE NOT ("topics" ? 'appliance');
