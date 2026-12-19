CREATE TABLE "inbound_calls" (
	"session_id" text PRIMARY KEY NOT NULL,
	"action" text NOT NULL,
	"state" text NOT NULL,
	"reason" text NOT NULL,
	"did" text,
	"caller" text,
	"trunk" text,
	"mode" text,
	"test_window" text,
	"active_slot" integer,
	"stop_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbound_calls_active_slot_unique" UNIQUE("active_slot")
);
--> statement-breakpoint
ALTER TABLE "worker_readiness" ADD COLUMN "inbound" boolean DEFAULT false NOT NULL;