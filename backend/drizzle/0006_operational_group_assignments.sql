CREATE TABLE "operational_group_assignments" (
	"group_id" uuid PRIMARY KEY NOT NULL,
	"line_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"canonical_uid" varchar(30) NOT NULL,
	"confirmed_by" uuid,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operational_group_assignments_canonical_uid_unique" UNIQUE("canonical_uid")
);
--> statement-breakpoint
ALTER TABLE "operational_group_assignments" ADD CONSTRAINT "operational_group_assignments_connection_id_messaging_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."messaging_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_group_assignments" ADD CONSTRAINT "operational_group_assignments_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "operational_group_assignments" ADD CONSTRAINT "operational_group_assignments_group_line_fk" FOREIGN KEY ("group_id","line_id") REFERENCES "public"."groups"("id","line_id") ON DELETE no action ON UPDATE no action;