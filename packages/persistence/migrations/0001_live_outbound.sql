ALTER TABLE "call_attempts" ADD COLUMN "usage_seconds" double precision;--> statement-breakpoint
ALTER TABLE "call_attempts" ADD COLUMN "observation_gap" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "operations" ADD COLUMN "attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "operations" ADD COLUMN "stop_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "mode" text DEFAULT 'local-test' NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_readiness" ADD COLUMN "mode" text DEFAULT 'local-test' NOT NULL;--> statement-breakpoint
ALTER TABLE "operations" ADD CONSTRAINT "operations_attempt_id_call_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."call_attempts"("id") ON DELETE no action ON UPDATE no action;