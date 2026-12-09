import prisma from "../db.server";
import { json } from "../utils/jsonResponse";
import { processShopifyOrder } from "../services/netsuite/orderSync.service";
import { authenticate, sessionStorage } from "../shopify.server";
import { fetchShopifyOrderById } from "../services/shopify/order.service";

export async function action({ request }) {
  console.log("[RETRY] ROUTE ENTERED");
  let requestedOrderSyncId = null;

  try {
    console.log("[RETRY] STARTING SHOPIFY ADMIN AUTH");

    await authenticate.admin(request);

    console.log("[RETRY] SHOPIFY ADMIN AUTH SUCCESS");

      const { orderSyncId } = await request.json();
    requestedOrderSyncId = Number(orderSyncId);
    console.log("RETRY REQUEST STARTED");
console.log("orderSyncId =", orderSyncId);

    const orderSync = await prisma.orderSync.findUnique({
      where: {
        id: Number(orderSyncId),
      },
    });
// console.log(
//   "ORDER SYNC",
//   JSON.stringify(orderSync, null, 2)
// );
    if (!orderSync) {
      return json(
        {
          success: false,
          error: "Order not found",
        },
        404
      );
    }

    if (orderSync.netsuiteOrderId) {
      return json(
        {
          success: false,
          error:
            "Order already exists in NetSuite",
        },
        400
      );
    }

    if (!orderSync.shopifyOrderId) {
      return json(
        {
          success: false,
          error: "Shopify order ID missing for retry",
        },
        400
      );
    }

    const shopDomain = process.env.SHOP;
    const session = await sessionStorage.loadSession(`offline_${shopDomain}`);

    if (!session) {
      return json(
        {
          success: false,
          error: "Offline Shopify session not found",
        },
        400
      );
    }

    const freshShopifyOrder = await fetchShopifyOrderById({
      shop: shopDomain,
      accessToken: session.accessToken,
      orderId: orderSync.shopifyOrderId,
    });

    const [failedCreateLog, successfulCreateLog] = await Promise.all([
      prisma.orderSyncLog.findFirst({
        where: { orderSyncId: orderSync.id, eventType: { in: ["CREATE", "ORDER_CREATE"] }, status: "FAILED" },
        select: { id: true },
      }),
      prisma.orderSyncLog.findFirst({
        where: { orderSyncId: orderSync.id, eventType: { in: ["CREATE", "ORDER_CREATE"] }, status: "SUCCESS" },
        select: { id: true },
      }),
    ]);
    if (orderSync.status !== "FAILED" || !failedCreateLog || successfulCreateLog) {
      return json({ success: false, error: "Order is not eligible for creation retry" }, 409);
    }

    const claim = await prisma.orderSync.updateMany({
      where: { id: orderSync.id, status: "FAILED", netsuiteOrderId: null },
      data: { status: "PROCESSING", webhookPayload: freshShopifyOrder },
    });
    if (!claim.count) {
      return json({ success: false, error: "Order is already being processed" }, 409);
    }

    const netsuiteOrderId =
      await processShopifyOrder(
        orderSync.id,
        { shopifyOrder: freshShopifyOrder }
      );
console.log(
  "RETRY SUCCESS",
  netsuiteOrderId
);
    return json({
      success: true,
      netsuiteOrderId,
    });
  } catch (error) {
    // Restore eligibility when the failure happened before the processor could
    // persist its own FAILED status (for example, while fetching Shopify data).
    if (Number.isInteger(requestedOrderSyncId) && requestedOrderSyncId > 0) {
      await prisma.orderSync.updateMany({
        where: { id: requestedOrderSyncId, status: "PROCESSING", netsuiteOrderId: null },
        data: { status: "FAILED", errorMessage: error.message },
      }).catch((updateError) => console.error("[RETRY] Failed to restore order status", updateError));
    }
    return json(
      {
        success: false,
        error: error.message,
      },
      500
    );
  }
}
