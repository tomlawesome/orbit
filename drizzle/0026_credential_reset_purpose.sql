ALTER TABLE "credential_setup_tokens" DROP CONSTRAINT "credential_setup_tokens_purpose";--> statement-breakpoint
ALTER TABLE "credential_setup_tokens" ADD CONSTRAINT "credential_setup_tokens_purpose" CHECK ("credential_setup_tokens"."purpose" IN ('setup','recovery','reset'));--> statement-breakpoint
ALTER TABLE "credential_setup_tokens" ADD COLUMN "send_confirmed" boolean DEFAULT true NOT NULL;