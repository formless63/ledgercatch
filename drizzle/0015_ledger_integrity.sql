CREATE TABLE "claim_lines" (
	"owner_id" text NOT NULL,
	"claim_id" uuid NOT NULL,
	"allocation_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"payment_method_id" uuid NOT NULL,
	"payer_entity_id" uuid NOT NULL,
	"payment_label" text,
	"payment_last4" text,
	"external_order_id" text NOT NULL,
	"merchant_name" text,
	"source" text NOT NULL,
	"order_date" date,
	"amount_minor" bigint NOT NULL,
	"gross_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"category_breakdown" jsonb,
	CONSTRAINT "claim_lines_claim_id_allocation_id_pk" PRIMARY KEY("claim_id","allocation_id")
);
--> statement-breakpoint
CREATE TABLE "export_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"export_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"entity_id" uuid NOT NULL,
	"allocation_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"gross_minor" bigint NOT NULL,
	"provider" text NOT NULL,
	"reference" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "export_receipts" (
	"owner_id" text NOT NULL,
	"attempt_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"remote_id" text NOT NULL,
	"remote_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "export_receipts_attempt_id_reference_pk" PRIMARY KEY("attempt_id","reference")
);
--> statement-breakpoint
CREATE TABLE "extension_receipts" (
	"owner_id" text NOT NULL,
	"installation" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	"build" text NOT NULL,
	"recorder" integer NOT NULL,
	"capture_id" uuid,
	"document_id" uuid,
	"duplicate" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ledger_transitions" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"identity" text NOT NULL,
	"type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_aliases" (
	"owner_id" text NOT NULL,
	"source" text NOT NULL,
	"external_order_id" text NOT NULL,
	"former_id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"mode" text NOT NULL,
	"changes" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "evidence_cleanup" (
	"owner_id" text NOT NULL,
	"storage_key" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evidence_exceptions" (
	"owner_id" text NOT NULL,
	"order_id" uuid PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_document_links" (
	"owner_id" text NOT NULL,
	"document_id" uuid NOT NULL,
	"source" text NOT NULL,
	"external_order_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_document_links_owner_id_source_external_order_id_document_id_pk" PRIMARY KEY("owner_id","source","external_order_id","document_id")
);
--> statement-breakpoint
ALTER TABLE "allocations" ADD COLUMN "category_breakdown" jsonb;--> statement-breakpoint
ALTER TABLE "enrichment_tasks" ADD COLUMN "lease" uuid;--> statement-breakpoint
ALTER TABLE "enrichment_tasks" ADD COLUMN "capture_id" uuid;--> statement-breakpoint
ALTER TABLE "enrichment_tasks" ADD COLUMN "missing_before" text[];--> statement-breakpoint
ALTER TABLE "enrichment_tasks" ADD COLUMN "fields_filled" text[];--> statement-breakpoint
ALTER TABLE "exports" ADD COLUMN "currency" text;--> statement-breakpoint
ALTER TABLE "exports" ADD COLUMN "attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "exports" ADD COLUMN "reviewed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "manual_fields" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "claim_lines" ADD CONSTRAINT "claim_lines_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claim_lines" ADD CONSTRAINT "claim_lines_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_attempts" ADD CONSTRAINT "export_attempts_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_receipts" ADD CONSTRAINT "export_receipts_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "export_receipts" ADD CONSTRAINT "export_receipts_attempt_id_export_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."export_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extension_receipts" ADD CONSTRAINT "extension_receipts_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_transitions" ADD CONSTRAINT "ledger_transitions_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_aliases" ADD CONSTRAINT "order_aliases_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_aliases" ADD CONSTRAINT "order_aliases_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_batches" ADD CONSTRAINT "review_batches_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_cleanup" ADD CONSTRAINT "evidence_cleanup_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_exceptions" ADD CONSTRAINT "evidence_exceptions_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "evidence_exceptions" ADD CONSTRAINT "evidence_exceptions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_document_links" ADD CONSTRAINT "pending_document_links_owner_id_user_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_document_links" ADD CONSTRAINT "pending_document_links_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "claim_lines_order" ON "claim_lines" USING btree ("owner_id","order_id");--> statement-breakpoint
CREATE INDEX "export_attempt_order" ON "export_attempts" USING btree ("owner_id","order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "export_attempt_reference" ON "export_attempts" USING btree ("owner_id","connection_id","reference");--> statement-breakpoint
CREATE UNIQUE INDEX "extension_receipt_request_idx" ON "extension_receipts" USING btree ("owner_id","installation","request_id");--> statement-breakpoint
CREATE INDEX "extension_receipt_owner_idx" ON "extension_receipts" USING btree ("owner_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_transition_identity" ON "ledger_transitions" USING btree ("owner_id","type","identity");--> statement-breakpoint
CREATE UNIQUE INDEX "order_alias_identity" ON "order_aliases" USING btree ("owner_id","source","external_order_id");--> statement-breakpoint
CREATE INDEX "order_alias_target" ON "order_aliases" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "review_batches_owner_idx" ON "review_batches" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "evidence_cleanup_owner_idx" ON "evidence_cleanup" USING btree ("owner_id","created_at");