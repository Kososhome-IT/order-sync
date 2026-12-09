CREATE TABLE "OrderResyncCursor" (
    "id" TEXT NOT NULL,
    "lastShopifyOrderId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrderResyncCursor_pkey" PRIMARY KEY ("id")
);
