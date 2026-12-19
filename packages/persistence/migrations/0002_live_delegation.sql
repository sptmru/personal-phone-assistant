CREATE TABLE "delegations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"offset_ms" integer,
	"state" text NOT NULL,
	"delivery" text DEFAULT 'NONE' NOT NULL,
	"usage" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reasoning_sessions" (
	"task_id" uuid PRIMARY KEY NOT NULL,
	"backend" text NOT NULL,
	"checkpoint" text
);
--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delegations" ADD CONSTRAINT "delegations_attempt_id_call_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."call_attempts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reasoning_sessions" ADD CONSTRAINT "reasoning_sessions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "delegations_provider_key" ON "delegations" USING btree ("session_id","provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delegations_one_active" ON "delegations" USING btree ("task_id") WHERE "delegations"."state" = 'RUNNING';--> statement-breakpoint
CREATE INDEX "delegations_task" ON "delegations" USING btree ("task_id");