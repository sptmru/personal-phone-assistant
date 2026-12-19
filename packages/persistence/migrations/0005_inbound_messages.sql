ALTER TABLE "call_attempts" ADD COLUMN "direction" text DEFAULT 'outbound' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD COLUMN "observing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD COLUMN "segments" jsonb;--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD COLUMN "task_id" uuid;--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD CONSTRAINT "inbound_calls_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;