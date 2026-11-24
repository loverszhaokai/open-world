ALTER TABLE "cost_events" ADD COLUMN "shadow_cost_cents" numeric(24, 7);--> statement-breakpoint
ALTER TABLE "cost_events" ADD COLUMN "shadow_cost_source" text;--> statement-breakpoint
ALTER TABLE "cost_events" ADD COLUMN "shadow_pricing_version" text;