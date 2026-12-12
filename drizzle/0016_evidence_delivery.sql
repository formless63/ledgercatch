ALTER TABLE "extension_receipts" ADD COLUMN "document_source" text;--> statement-breakpoint
ALTER TABLE "extension_receipts" ADD COLUMN "document_external_order_id" text;--> statement-breakpoint
ALTER TABLE "export_archives" ADD COLUMN "upload_id" text;