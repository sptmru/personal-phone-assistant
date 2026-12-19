ALTER TABLE "inbound_calls" ADD COLUMN "cleanup_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "inbound_calls" ADD COLUMN "next_cleanup_at" timestamp with time zone;