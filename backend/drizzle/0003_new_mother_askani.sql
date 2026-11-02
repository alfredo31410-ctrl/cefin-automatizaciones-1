CREATE TABLE "mcp_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" varchar(50) NOT NULL,
	"encrypted_payload" text NOT NULL,
	"encryption_iv" varchar(64) NOT NULL,
	"auth_tag" varchar(64) NOT NULL,
	"encryption_key_version" integer DEFAULT 1 NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_credentials_key_version_positive" CHECK ("mcp_credentials"."encryption_key_version" > 0),
	CONSTRAINT "mcp_credentials_version_positive" CHECK ("mcp_credentials"."version" > 0)
);
--> statement-breakpoint
CREATE TABLE "oauth_authorization_flows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"messaging_connection_id" uuid NOT NULL,
	"initiated_by_user_id" uuid NOT NULL,
	"state_hash" varchar(64) NOT NULL,
	"encrypted_payload" text NOT NULL,
	"encryption_iv" varchar(64) NOT NULL,
	"auth_tag" varchar(64) NOT NULL,
	"encryption_key_version" integer DEFAULT 1 NOT NULL,
	"issuer" varchar(2048),
	"redirect_uri" varchar(2048) NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "oauth_authorization_flows_state_hash_unique" UNIQUE("state_hash"),
	CONSTRAINT "oauth_authorization_flows_key_version_positive" CHECK ("oauth_authorization_flows"."encryption_key_version" > 0)
);
--> statement-breakpoint
ALTER TABLE "messaging_connections" ADD COLUMN "authorization_status" varchar(50) DEFAULT 'UNAUTHORIZED' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_authorization_flows" ADD CONSTRAINT "oauth_authorization_flows_messaging_connection_id_messaging_connections_id_fk" FOREIGN KEY ("messaging_connection_id") REFERENCES "public"."messaging_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_authorization_flows" ADD CONSTRAINT "oauth_authorization_flows_initiated_by_user_id_users_id_fk" FOREIGN KEY ("initiated_by_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mcp_credentials_provider_idx" ON "mcp_credentials" USING btree ("provider");--> statement-breakpoint
CREATE INDEX "oauth_authorization_flows_connection_idx" ON "oauth_authorization_flows" USING btree ("messaging_connection_id");--> statement-breakpoint
CREATE INDEX "oauth_authorization_flows_expires_at_idx" ON "oauth_authorization_flows" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "messaging_connections_authorization_status_idx" ON "messaging_connections" USING btree ("authorization_status");--> statement-breakpoint
CREATE INDEX "messaging_connections_credential_reference_idx" ON "messaging_connections" USING btree ("credential_reference");
