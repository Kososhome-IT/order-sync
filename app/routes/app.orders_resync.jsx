import prisma from "../db.server";
import { authenticate, sessionStorage, unauthenticated } from "../shopify.server";
import { processShopifyOrder } from "../services/netsuite/orderSync.service";
import { getOrderSource } from "../services/shopify/orderSource.service";
import { fetchShopifyOrderById } from "../services/shopify/order.service";
import { json } from "../utils/jsonResponse";
import { SHOPIFY_CONFIG } from "../constants/integrationConfig";

const LOG = "[ORDER RESYNC]";
const CURSOR_ID = "shopify-orders";
const PAGE_SIZE = 5;
const FAILED_RETRY_BATCH_SIZE = 5;

export async function action({ request }) {
  await authenticate.admin(request);
  if (request.method !== "POST") {
    return json({ success: false, error: "Method not allowed" }, { status: 405 });
  }

  const shop = process.env.SHOP;
  const session = await sessionStorage.loadSession(`offline_${shop}`);
  if (!session?.accessToken) {
    return json({ success: false, error: "Offline Shopify session not found" }, { status: 400 });
  }

  const summary = { checked: 0, created: 0, retried: 0, successful: 0, skipped: 0, failed: 0 };
  const startedAt = new Date();
  try {
    let cursor = await prisma.orderResyncCursor.findUnique({ where: { id: CURSOR_ID } });
    if (!cursor?.scanStartedAt) {
      const baseCursor = cursor?.lastShopifyOrderId || "0";
      cursor = await prisma.orderResyncCursor.upsert({
        where: { id: CURSOR_ID },
        create: {
          id: CURSOR_ID,
          lastShopifyOrderId: baseCursor,
          scanStartedAt: startedAt,
          scanMaxShopifyOrderId: baseCursor,
          nextPageUrl: null,
          failedRetryCursor: null,
          failedRetryDone: false,
        },
        update: {
          scanStartedAt: startedAt,
          scanMaxShopifyOrderId: baseCursor,
          nextPageUrl: null,
          failedRetryCursor: null,
          failedRetryDone: false,
        },
      });
      console.log(`${LOG} Run started`, JSON.stringify({ fromCursor: baseCursor, startedAt: startedAt.toISOString() }));
    }

    // Retry a small group per request so large backlogs cannot exceed the proxy timeout.
    if (!cursor.failedRetryDone) {
      const failedOrders = await prisma.orderSync.findMany({
        where: {
          status: "FAILED",
          netsuiteOrderId: null,
          ...(cursor.failedRetryCursor ? { id: { gt: cursor.failedRetryCursor } } : {}),
          logs: {
            some: { eventType: { in: ["CREATE", "ORDER_CREATE"] }, status: "FAILED" },
            none: { eventType: { in: ["CREATE", "ORDER_CREATE"] }, status: "SUCCESS" },
          },
        },
        orderBy: { id: "asc" },
        take: FAILED_RETRY_BATCH_SIZE,
      });

      for (const record of failedOrders) {
        summary.checked += 1;
        try {
          const shopifyOrder = await fetchShopifyOrderById({
            shop,
            accessToken: session.accessToken,
            orderId: record.shopifyOrderId,
          });
          if (hasResyncSkipTag(shopifyOrder)) {
            await prisma.orderSync.updateMany({
              where: { id: record.id, status: "FAILED", netsuiteOrderId: null },
              data: { status: "SKIPPED", errorMessage: "Skipped by Shopify RESYNC_SKIP/SKIP tag" },
            });
            summary.skipped += 1;
            console.log(`${LOG} Skipped tagged failed order`, JSON.stringify({ shopifyOrderId: record.shopifyOrderId, tags: shopifyOrder.tags }));
            continue;
          }
          const result = await processOrderRecord({ record, shopifyOrder, shop, retry: true });
          summary.retried += result.retried ? 1 : 0;
          summary.successful += result.outcome === "successful" ? 1 : 0;
          summary.skipped += result.outcome === "skipped" ? 1 : 0;
          summary.failed += result.outcome === "failed" ? 1 : 0;
        } catch (error) {
          summary.failed += 1;
          console.error(`${LOG} Failed to prepare retry`, JSON.stringify({ orderSyncId: record.id, error: error.message }));
        }
      }

      const lastFailedId = failedOrders.at(-1)?.id ?? cursor.failedRetryCursor;
      const retryPhaseDone = failedOrders.length < FAILED_RETRY_BATCH_SIZE;
      cursor = await prisma.orderResyncCursor.update({
        where: { id: CURSOR_ID },
        data: { failedRetryCursor: lastFailedId, failedRetryDone: retryPhaseDone },
      });

      if (!retryPhaseDone || failedOrders.length > 0) {
        console.log(`${LOG} Retry batch progress`, JSON.stringify({ ...summary, afterOrderSyncId: lastFailedId }));
        return json({ success: true, hasMore: true, phase: "retry", summary, fromCursor: cursor.lastShopifyOrderId });
      }
    }

    const fromCursor = cursor.lastShopifyOrderId || "0";
    const initialUrl = `https://${shop}/admin/api/${SHOPIFY_CONFIG.apiVersions.adminRest}/orders.json?status=any&limit=${PAGE_SIZE}&since_id=${encodeURIComponent(fromCursor)}`;
    const page = await fetchOrdersPage(cursor.nextPageUrl || initialUrl, session.accessToken);
    let highestOrderId = cursor.scanMaxShopifyOrderId || fromCursor;

    for (const shopifyOrder of page.orders) {
      summary.checked += 1;
      const shopifyOrderId = String(shopifyOrder.id);
      if (BigInt(shopifyOrderId) > BigInt(highestOrderId)) highestOrderId = shopifyOrderId;
      if (hasResyncSkipTag(shopifyOrder)) {
        summary.skipped += 1;
        console.log(`${LOG} Skipped tagged Shopify order`, JSON.stringify({ shopifyOrderId, tags: shopifyOrder.tags }));
        continue;
      }
      let record = await prisma.orderSync.findUnique({ where: { shopifyOrderId } });
      let createdThisRun = false;

      if (!record) {
        try {
          record = await prisma.orderSync.create({
            data: {
              shopifyOrderId,
              shopifyOrderName: shopifyOrder.name || null,
              originSystem: "SHOPIFY",
              lastSyncedFrom: "SHOPIFY",
              status: "PENDING",
              action: "CREATE",
              webhookPayload: shopifyOrder,
            },
          });
          summary.created += 1;
          createdThisRun = true;
        } catch (error) {
          if (error.code !== "P2002") throw error;
          record = await prisma.orderSync.findUnique({ where: { shopifyOrderId } });
        }
      }

      if (!record) throw new Error(`Could not create or find OrderSync for Shopify order ${shopifyOrderId}`);
      // A prior request may have created the record but timed out before claiming it.
      const shouldProcess = createdThisRun || (record.status === "PENDING" && record.action === "CREATE" && !record.netsuiteOrderId);
      if (!shouldProcess) {
        summary.skipped += 1;
        continue;
      }

      const result = await processOrderRecord({ record, shopifyOrder, shop, retry: false });
      summary.successful += result.outcome === "successful" ? 1 : 0;
      summary.skipped += result.outcome === "skipped" ? 1 : 0;
      summary.failed += result.outcome === "failed" ? 1 : 0;
    }

    const hasMore = Boolean(page.nextUrl);
    if (hasMore) {
      await prisma.orderResyncCursor.update({
        where: { id: CURSOR_ID },
        data: { nextPageUrl: page.nextUrl, scanMaxShopifyOrderId: highestOrderId },
      });
    } else {
      await prisma.orderResyncCursor.update({
        where: { id: CURSOR_ID },
        data: {
          lastShopifyOrderId: highestOrderId,
          scanStartedAt: null,
          nextPageUrl: null,
          scanMaxShopifyOrderId: null,
          failedRetryCursor: null,
          failedRetryDone: true,
        },
      });
    }

    console.log(`${LOG} Batch progress`, JSON.stringify({ ...summary, hasMore, fromCursor, toCursor: highestOrderId }));
    return json({ success: true, hasMore, phase: "scan", summary, fromCursor, toCursor: highestOrderId });
  } catch (error) {
    console.error(`${LOG} Batch failed`, JSON.stringify({ ...summary, error: error.message }));
    return json({ success: false, summary, error: error.message }, { status: 500 });
  }
}

async function fetchOrdersPage(url, accessToken) {
  let response;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    response = await fetch(url, {
      headers: { Accept: "application/json", "X-Shopify-Access-Token": accessToken },
    });
    if (response.status !== 429) break;
    const retryAfter = Number(response.headers.get("Retry-After") || 2);
    await new Promise((resolve) => setTimeout(resolve, retryAfter * 1000));
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.errors || `Shopify orders request failed with HTTP ${response.status}`);
  const nextLink = response.headers.get("Link")?.split(",").find((part) => part.includes('rel="next"'));
  const nextUrl = nextLink?.match(/<([^>]+)>/)?.[1] || null;
  return { orders: body.orders || [], nextUrl };
}

async function processOrderRecord({ record, shopifyOrder, shop, retry }) {
  const claim = await prisma.orderSync.updateMany({
    where: { id: record.id, status: retry ? "FAILED" : "PENDING", netsuiteOrderId: null },
    data: { status: "PROCESSING", webhookPayload: shopifyOrder },
  });
  if (!claim.count) return { outcome: "skipped", retried: false };

  try {
    const { admin } = await unauthenticated.admin(shop);
    const source = await getOrderSource(admin, shopifyOrder.id);
    if (source === "NETSUITE") {
      await prisma.orderSync.update({ where: { id: record.id }, data: { status: "SKIPPED" } });
      return { outcome: "skipped", retried: false };
    }

    const netsuiteOrderId = await processShopifyOrder(record.id, { shopifyOrder });
    await prisma.orderSync.update({
      where: { id: record.id },
      data: { status: "SUCCESS", netsuiteOrderId, errorMessage: null },
    });
    return { outcome: "successful", retried: retry };
  } catch (error) {
    const failureUpdate = await prisma.orderSync.updateMany({
      where: { id: record.id, status: "PROCESSING", netsuiteOrderId: null },
      data: { status: "FAILED", errorMessage: error.message },
    });
    if (failureUpdate.count) {
      await prisma.orderSyncLog.create({
        data: {
          orderSyncId: record.id,
          sourceSystem: "SHOPIFY",
          direction: "SHOPIFY_TO_NETSUITE",
          eventType: "CREATE",
          status: "FAILED",
          message: error.message,
          errorPayload: { message: error.message },
        },
      });
    }
    console.error(`${LOG} Order processing failed`, JSON.stringify({ shopifyOrderId: record.shopifyOrderId, orderSyncId: record.id, error: error.message }));
    return { outcome: "failed", retried: retry };
  }
}

function hasResyncSkipTag(order) {
  const tags = Array.isArray(order?.tags)
    ? order.tags
    : String(order?.tags || "").split(",");
  return tags.some((tag) => ["RESYNC_SKIP", "SKIP"].includes(String(tag).trim().toUpperCase()));
}
