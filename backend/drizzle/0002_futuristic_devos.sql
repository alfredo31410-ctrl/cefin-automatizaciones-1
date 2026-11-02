CREATE TABLE "delivery_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger_id" uuid,
	"provider" varchar(50) NOT NULL,
	"messaging_connection_id" uuid,
	"provider_resource_id" varchar(255),
	"provider_job_id" varchar(255),
	"status" varchar(50) DEFAULT 'CREATED' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"idempotency_key" varchar(255) NOT NULL,
	"raw_provider_status" varchar(100),
	"error_code" varchar(100),
	"error_message" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	CONSTRAINT "delivery_attempts_idempotency_key_unique" UNIQUE("idempotency_key"),
	CONSTRAINT "delivery_attempts_attempt_positive" CHECK ("delivery_attempts"."attempt" > 0)
);
--> statement-breakpoint
CREATE TABLE "messaging_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"line_id" uuid NOT NULL,
	"provider" varchar(50) DEFAULT 'FUNNELCHAT' NOT NULL,
	"external_account_id" varchar(255),
	"external_device_id" varchar(255),
	"connection_type" varchar(50) NOT NULL,
	"status" varchar(50) DEFAULT 'ACTIVE' NOT NULL,
	"credential_reference" varchar(255),
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messaging_connections_line_provider_device_unique" UNIQUE("line_id","provider","external_device_id")
);
--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "messaging_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_group_id" varchar(255);--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_group_uid" varchar(255);--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_device_id" varchar(255);--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_type" varchar(100);--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_status" varchar(100);--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_is_api" boolean;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_origin" varchar(100);--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "provider_metadata" jsonb;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "last_synced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "stale_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_trigger_id_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."triggers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_messaging_connection_id_messaging_connections_id_fk" FOREIGN KEY ("messaging_connection_id") REFERENCES "public"."messaging_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messaging_connections" ADD CONSTRAINT "messaging_connections_line_id_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."lines"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_attempts_trigger_id_idx" ON "delivery_attempts" USING btree ("trigger_id");--> statement-breakpoint
CREATE INDEX "delivery_attempts_connection_id_idx" ON "delivery_attempts" USING btree ("messaging_connection_id");--> statement-breakpoint
CREATE INDEX "delivery_attempts_status_idx" ON "delivery_attempts" USING btree ("status");--> statement-breakpoint
CREATE INDEX "messaging_connections_line_id_idx" ON "messaging_connections" USING btree ("line_id");--> statement-breakpoint
CREATE INDEX "messaging_connections_status_idx" ON "messaging_connections" USING btree ("status");--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_messaging_connection_id_messaging_connections_id_fk" FOREIGN KEY ("messaging_connection_id") REFERENCES "public"."messaging_connections"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "groups_messaging_connection_id_idx" ON "groups" USING btree ("messaging_connection_id");--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_connection_provider_id_unique" UNIQUE("messaging_connection_id","provider_group_id");--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_connection_provider_uid_unique" UNIQUE("messaging_connection_id","provider_group_uid");