ALTER TYPE "public"."auth_event_type" ADD VALUE 'device_key_created';--> statement-breakpoint
ALTER TYPE "public"."auth_event_type" ADD VALUE 'device_key_revoked';--> statement-breakpoint
ALTER TYPE "public"."auth_event_type" ADD VALUE 'capture_rejected';--> statement-breakpoint
CREATE TABLE "device_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_hash" text NOT NULL,
	"hint" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "device_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
ALTER TABLE "device_keys" ADD CONSTRAINT "device_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "device_keys_user_id_idx" ON "device_keys" USING btree ("user_id");