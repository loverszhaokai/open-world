ALTER TABLE "goals" ADD COLUMN "progress_pct" integer;--> statement-breakpoint
ALTER TABLE "goals" ADD COLUMN "status_note" text;--> statement-breakpoint
ALTER TABLE "goals" ADD COLUMN "confidence" integer;--> statement-breakpoint
ALTER TABLE "goals" ADD COLUMN "blockers" text;--> statement-breakpoint
ALTER TABLE "goals" ADD COLUMN "blocked" boolean DEFAULT false NOT NULL;