CREATE TABLE "pilot_group_approvals" (
	"group_id" uuid PRIMARY KEY NOT NULL,
	"line_id" uuid NOT NULL,
	"canonical_uid" varchar(30) NOT NULL,
	"target" jsonb NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pilot_group_approvals_canonical_uid_unique" UNIQUE("canonical_uid")
);
--> statement-breakpoint
ALTER TABLE "automations" ADD COLUMN "pilot_target" jsonb;--> statement-breakpoint
ALTER TABLE "pilot_group_approvals" ADD CONSTRAINT "pilot_group_approvals_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pilot_group_approvals" ADD CONSTRAINT "pilot_group_approvals_group_line_fk" FOREIGN KEY ("group_id","line_id") REFERENCES "public"."groups"("id","line_id") ON DELETE no action ON UPDATE no action;