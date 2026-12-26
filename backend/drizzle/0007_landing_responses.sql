CREATE TABLE "landing_responses" (
	"id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"audience" varchar(8) NOT NULL,
	"name" varchar(100) NOT NULL,
	"email" varchar(254) NOT NULL,
	"category" varchar(80) NOT NULL,
	"message" varchar(1500) NOT NULL,
	"consent" boolean NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" varchar(8) DEFAULT 'new' NOT NULL,
	CONSTRAINT "pk_landing_responses" PRIMARY KEY("id"),
	CONSTRAINT "ck_landing_audience" CHECK ("landing_responses"."audience" in ('business', 'owner')),
	CONSTRAINT "ck_landing_status" CHECK ("landing_responses"."status" in ('new', 'reviewed')),
	CONSTRAINT "ck_landing_consent" CHECK ("landing_responses"."consent" = true)
);
--> statement-breakpoint
CREATE INDEX "ix_landing_created" ON "landing_responses" USING btree ("created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_landing_status_created" ON "landing_responses" USING btree ("status","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_landing_audience_created" ON "landing_responses" USING btree ("audience","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);