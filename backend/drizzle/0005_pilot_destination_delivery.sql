CREATE TABLE "pilot_device_limits" (
	"device_id" varchar(255) PRIMARY KEY NOT NULL,
	"next_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "automations" ADD COLUMN "multi_pilot" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD COLUMN "group_id" uuid;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD COLUMN "target" jsonb;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_group_id_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."groups"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_attempts_destination_queue_idx" ON "delivery_attempts" USING btree ("status","updated_at") WHERE "delivery_attempts"."group_id" is not null;--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_destination_unique" UNIQUE("trigger_id","group_id","provider","attempt");--> statement-breakpoint
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_target_pair" CHECK (("delivery_attempts"."group_id" is null) = ("delivery_attempts"."target" is null));