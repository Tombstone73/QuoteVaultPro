CREATE TABLE "organization_ai_shop_instructions" (
  "id" varchar PRIMARY KEY DEFAULT gen_random_uuid()::text,
  "organization_id" varchar NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "title" text NOT NULL,
  "instruction" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "revision" integer NOT NULL DEFAULT 1,
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "updated_by_user_id" varchar REFERENCES "users"("id") ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX "organization_ai_shop_instructions_org_idx" ON "organization_ai_shop_instructions" ("organization_id");
