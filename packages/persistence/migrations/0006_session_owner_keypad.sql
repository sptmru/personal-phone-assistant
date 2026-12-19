ALTER TABLE "inbound_calls" ADD COLUMN "owner_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "worker_readiness" ADD COLUMN "inbound_owner" boolean DEFAULT false NOT NULL;