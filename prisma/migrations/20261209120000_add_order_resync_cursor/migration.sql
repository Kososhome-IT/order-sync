-- Older deployments already created this table in 20261103090000_add_order_resync.
-- Keep the bootstrap idempotent for databases where that migration was recorded
-- but its table was not retained.
CREATE TABLE IF NOT EXISTS "OrderResyncCursor" (
    "id" SERIAL NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'SHOPIFY_ORDER_RESYNC',
    "lastOrderId" TEXT NOT NULL DEFAULT '0',
    "isRunning" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OrderResyncCursor_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "OrderResyncCursor_scope_key" ON "OrderResyncCursor"("scope");

ALTER TABLE "OrderResyncCursor"
    ADD COLUMN IF NOT EXISTS "scanStartedAt" TIMESTAMP(3),
    ADD COLUMN IF NOT EXISTS "nextPageUrl" TEXT,
    ADD COLUMN IF NOT EXISTS "scanMaxShopifyOrderId" TEXT,
    ADD COLUMN IF NOT EXISTS "failedRetryCursor" INTEGER,
    ADD COLUMN IF NOT EXISTS "failedRetryDone" BOOLEAN NOT NULL DEFAULT false;
