ALTER TABLE "Quote" ADD COLUMN IF NOT EXISTS "currentVersion" INTEGER NOT NULL DEFAULT 1;
-- statement-break
ALTER TABLE "Reservation" ADD COLUMN IF NOT EXISTS "quoteId" TEXT;
-- statement-break
CREATE UNIQUE INDEX IF NOT EXISTS "Reservation_quoteId_key" ON "Reservation"("quoteId");
-- statement-break
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "quoteVersion" INTEGER NOT NULL DEFAULT 1;
-- statement-break
ALTER TABLE "Invoice" ADD COLUMN IF NOT EXISTS "requiresAdjustment" BOOLEAN NOT NULL DEFAULT FALSE;
-- statement-break
CREATE TABLE IF NOT EXISTS "QuoteRevision" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "quoteId" TEXT NOT NULL REFERENCES "Quote"("id") ON DELETE RESTRICT,
  "version" INTEGER NOT NULL,
  "status" "QuoteStatus" NOT NULL DEFAULT 'DRAFT',
  "token" TEXT NOT NULL UNIQUE,
  "number" TEXT,
  "data" JSONB NOT NULL,
  "pdfUrl" TEXT,
  "editSeq" INTEGER NOT NULL DEFAULT 0,
  "publishedAt" TIMESTAMP(3),
  "signedAt" TIMESTAMP(3),
  "signedName" TEXT,
  "cgAcceptedAt" TIMESTAMP(3),
  "cgAcceptedIp" TEXT,
  "cgAcceptedUserAgent" TEXT,
  "cgAcceptedVersion" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- statement-break
CREATE UNIQUE INDEX IF NOT EXISTS "QuoteRevision_quoteId_version_key" ON "QuoteRevision"("quoteId", "version");
-- statement-break
CREATE INDEX IF NOT EXISTS "QuoteRevision_quoteId_status_idx" ON "QuoteRevision"("quoteId", "status");
-- statement-break
CREATE UNIQUE INDEX IF NOT EXISTS "QuoteRevision_one_pending" ON "QuoteRevision"("quoteId") WHERE "status" IN ('DRAFT', 'SUBMITTED');
-- statement-break
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Reservation_quoteId_fkey' AND conrelid = '"Reservation"'::regclass) THEN
    ALTER TABLE "Reservation" ADD CONSTRAINT "Reservation_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "Quote"("id") ON DELETE RESTRICT;
  END IF;
END $$;
-- statement-break
CREATE OR REPLACE FUNCTION prevent_signed_quote_revision_change() RETURNS TRIGGER AS $$
BEGIN
  IF OLD."status" = 'ACCEPTED' THEN
    RAISE EXCEPTION 'A signed quote version cannot be changed or deleted';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
-- statement-break
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'QuoteRevision_immutable_signed' AND tgrelid = '"QuoteRevision"'::regclass) THEN
    CREATE TRIGGER "QuoteRevision_immutable_signed" BEFORE UPDATE OR DELETE ON "QuoteRevision" FOR EACH ROW EXECUTE FUNCTION prevent_signed_quote_revision_change();
  END IF;
END $$;
-- statement-break
UPDATE "Reservation" r SET "quoteId" = q."id" FROM "Quote" q
WHERE r."quoteId" IS NULL AND q."status" = 'ACCEPTED'
  AND r."clientId" = q."clientId" AND r."startDate" = q."startDate" AND r."endDate" = q."endDate"
  AND NOT EXISTS (SELECT 1 FROM "Reservation" r2 WHERE r2."clientId" = r."clientId" AND r2."startDate" = r."startDate" AND r2."endDate" = r."endDate" AND r2."id" <> r."id")
  AND NOT EXISTS (SELECT 1 FROM "Quote" q2 WHERE q2."status" = 'ACCEPTED' AND q2."clientId" = q."clientId" AND q2."startDate" = q."startDate" AND q2."endDate" = q."endDate" AND q2."id" <> q."id")
  AND NOT EXISTS (SELECT 1 FROM "Reservation" linked WHERE linked."quoteId" = q."id");
