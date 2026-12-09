import prisma from "../db.server";
import { authenticate, sessionStorage, unauthenticated } from "../shopify.server";
import { processShopifyOrder } from "../services/netsuite/orderSync.service";
import { getOrderSource } from "../services/shopify/orderSource.service";
import { fetchShopifyOrderById } from "../services/shopify/order.service";
import { json } from "../utils/jsonResponse";
import { SHOPIFY_CONFIG } from "../constants/integrationConfig";

const LOG = "[ORDER RESYNC]";
const CURSOR_SCOPE = "SHOPIFY_ORDER_RESYNC";
const PAGE_SIZE = 5;
const BATCH_SIZE = 5;
const LOCK_MS = 120_000;

export async function loader({ request }) {
  await authenticate.admin(request);
  const cursor = await prisma.orderResyncCursor.findUnique({ where: { scope: CURSOR_SCOPE } });
  return json({ success: true, progress: serializeProgress(cursor) });
}

export async function action({ request }) {
  await authenticate.admin(request);
  if (request.method !== "POST") return json({ success: false, error: "Method not allowed" }, { status: 405 });

  const shop = process.env.SHOP;
  const session = await sessionStorage.loadSession(`offline_${shop}`);
  if (!session?.accessToken) return json({ success: false, error: "Offline Shopify session not found" }, { status: 400 });

  const now = new Date();
  await prisma.orderResyncCursor.upsert({ where: { scope: CURSOR_SCOPE }, create: { scope: CURSOR_SCOPE }, update: {} });
  let cursor = await prisma.orderResyncCursor.findUnique({ where: { scope: CURSOR_SCOPE } });
  const ownsNewRun = !cursor.scanStartedAt;
  const lock = await prisma.orderResyncCursor.updateMany({
    where: {
      scope: CURSOR_SCOPE,
      scanStartedAt: ownsNewRun ? null : { not: null },
      OR: [{ runLockUntil: null }, { runLockUntil: { lt: now } }],
    },
    data: { runLockUntil: new Date(now.getTime() + LOCK_MS), runLastError: null },
  });
  if (!lock.count) {
    cursor = await prisma.orderResyncCursor.findUnique({ where: { scope: CURSOR_SCOPE } });
    return json({ success: true, locked: true, hasMore: true, progress: serializeProgress(cursor) });
  }

  const summary = { checked: 0, created: 0, retried: 0, successful: 0, skipped: 0, failed: 0 };
  try {
    cursor = await prisma.orderResyncCursor.findUnique({ where: { scope: CURSOR_SCOPE } });
    if (ownsNewRun) {
      const baseCursor = cursor.lastOrderId || "0";
      const [shopifyTotal, failedRecords] = await Promise.all([
        countShopifyOrdersAfter(shop, baseCursor),
        prisma.orderSync.findMany({
          where: failedCreateWhere(),
          select: { shopifyOrderId: true },
        }),
      ]);
      cursor = await prisma.orderResyncCursor.update({
        where: { scope: CURSOR_SCOPE },
        data: {
          scanStartedAt: now,
          isRunning: true,
          scanMaxShopifyOrderId: baseCursor,
          nextPageUrl: null,
          failedRetryCursor: null,
          failedRetryDone: false,
          runTotal: shopifyTotal + failedRecords.length,
          runProcessed: 0,
          runCreated: 0,
          runRetried: 0,
          runSuccessful: 0,
          runSkipped: 0,
          runFailed: 0,
          runPhase: failedRecords.length ? "RETRY" : "SCAN",
          runLastError: null,
        },
      });
      console.log(`${LOG} Run started`, JSON.stringify({ fromCursor: baseCursor, total: cursor.runTotal }));
    }

    if (!cursor.failedRetryDone) {
      const failedOrders = await prisma.orderSync.findMany({
        where: {
          ...failedCreateWhere(),
          ...(cursor.failedRetryCursor ? { id: { gt: cursor.failedRetryCursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: BATCH_SIZE,
      });
      for (const record of failedOrders) {
        const before = { ...summary };
        summary.checked += 1;
        try {
          const shopifyOrder = await fetchShopifyOrderById({ shop, accessToken: session.accessToken, orderId: record.shopifyOrderId });
          if (hasResyncSkipTag(shopifyOrder)) {
            await prisma.orderSync.updateMany({
              where: { id: record.id, status: "FAILED", netsuiteOrderId: null },
              data: { status: "SKIPPED", errorMessage: "Skipped by Shopify RESYNC_SKIP/SKIP tag" },
            });
            summary.skipped += 1;
          } else {
            const result = await processOrderRecord({ record, shopifyOrder, shop, retry: true });
            summary.retried += result.retried ? 1 : 0;
            summary.successful += result.outcome === "successful" ? 1 : 0;
            summary.skipped += result.outcome === "skipped" ? 1 : 0;
            summary.failed += result.outcome === "failed" ? 1 : 0;
          }
        } catch (error) {
          summary.failed += 1;
          console.error(`${LOG} Failed to prepare retry`, JSON.stringify({ orderSyncId: record.id, error: error.message }));
        }
        const delta = Object.fromEntries(Object.keys(summary).map((key) => [key, summary[key] - before[key]]));
        await persistBatchProgress(record.id, delta, { failedRetryCursor: record.id, runPhase: "RETRY" });
      }

      const retryPhaseDone = failedOrders.length < BATCH_SIZE;
      cursor = await prisma.orderResyncCursor.update({
        where: { scope: CURSOR_SCOPE },
        data: { failedRetryDone: retryPhaseDone, runPhase: retryPhaseDone ? "SCAN" : "RETRY" },
      });
      if (failedOrders.length) {
        await releaseLock();
        return json({ success: true, hasMore: true, progress: serializeProgress(cursor) });
      }
    }

    const fromCursor = cursor.lastOrderId || "0";
    const initialUrl = `https://${shop}/admin/api/${SHOPIFY_CONFIG.apiVersions.adminRest}/orders.json?status=any&limit=${PAGE_SIZE}&since_id=${encodeURIComponent(fromCursor)}`;
    const page = await fetchOrdersPage(cursor.nextPageUrl || initialUrl, session.accessToken);
    let highestOrderId = cursor.scanMaxShopifyOrderId || fromCursor;
    for (const shopifyOrder of page.orders) {
      summary.checked += 1;
      const shopifyOrderId = String(shopifyOrder.id);
      if (BigInt(shopifyOrderId) > BigInt(highestOrderId)) highestOrderId = shopifyOrderId;
      if (hasResyncSkipTag(shopifyOrder)) {
        summary.skipped += 1;
        continue;
      }

      let record = await prisma.orderSync.findUnique({ where: { shopifyOrderId } });
      let createdThisRun = false;
      if (!record) {
        try {
          record = await prisma.orderSync.create({
            data: { shopifyOrderId, shopifyOrderName: shopifyOrder.name || null, originSystem: "SHOPIFY", lastSyncedFrom: "SHOPIFY", status: "PENDING", action: "CREATE", webhookPayload: shopifyOrder },
          });
          summary.created += 1;
          createdThisRun = true;
        } catch (error) {
          if (error.code !== "P2002") throw error;
          record = await prisma.orderSync.findUnique({ where: { shopifyOrderId } });
        }
      }
      if (!record) throw new Error(`Could not create or find OrderSync for Shopify order ${shopifyOrderId}`);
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
      cursor = await persistBatchProgress(null, summary, { nextPageUrl: page.nextUrl, scanMaxShopifyOrderId: highestOrderId, runPhase: "SCAN" });
      await releaseLock();
    } else {
      cursor = await persistBatchProgress(null, summary, {
        lastOrderId: highestOrderId,
        isRunning: false,
        scanStartedAt: null,
        nextPageUrl: null,
        scanMaxShopifyOrderId: null,
        failedRetryCursor: null,
        failedRetryDone: true,
        runPhase: "COMPLETED",
        runLastError: null,
        runLockUntil: null,
      });
    }
    console.log(`${LOG} Batch progress`, JSON.stringify(serializeProgress(cursor)));
    return json({ success: true, hasMore, progress: serializeProgress(cursor) });
  } catch (error) {
    console.error(`${LOG} Batch failed`, JSON.stringify({ ...summary, error: error.message }));
    await prisma.orderResyncCursor.updateMany({
      where: { scope: CURSOR_SCOPE },
      data: { runLockUntil: null, runLastError: error.message, runPhase: "PAUSED" },
    }).catch(() => {});
    cursor = await prisma.orderResyncCursor.findUnique({ where: { scope: CURSOR_SCOPE } }).catch(() => null);
    return json({ success: false, progress: serializeProgress(cursor), error: error.message }, { status: 500 });
  }

  async function persistBatchProgress(lastFailedId, batch, extra = {}) {
    const data = {
      runProcessed: { increment: batch.checked },
      runCreated: { increment: batch.created },
      runRetried: { increment: batch.retried },
      runSuccessful: { increment: batch.successful },
      runSkipped: { increment: batch.skipped },
      runFailed: { increment: batch.failed },
      ...extra,
    };
    if (lastFailedId) data.failedRetryCursor = lastFailedId;
    return prisma.orderResyncCursor.update({ where: { scope: CURSOR_SCOPE }, data });
  }

  async function releaseLock() {
    await prisma.orderResyncCursor.updateMany({ where: { scope: CURSOR_SCOPE }, data: { runLockUntil: null } });
  }
}

function failedCreateWhere() {
  return {
    status: "FAILED",
    netsuiteOrderId: null,
    logs: {
      some: { eventType: { in: ["CREATE", "ORDER_CREATE"] }, status: "FAILED" },
      none: { eventType: { in: ["CREATE", "ORDER_CREATE"] }, status: "SUCCESS" },
    },
  };
}

async function countShopifyOrdersAfter(shop, cursor) {
  const { admin } = await unauthenticated.admin(shop);
  const response = await admin.graphql(
    `#graphql
      query OrdersCountAfterCursor($query: String!) {
        ordersCount(query: $query, limit: null) { count precision }
      }
    `,
    { variables: { query: `id:>${cursor}` } }
  );
  const result = await response.json();
  if (result.errors?.length) throw new Error(`Failed to count Shopify orders: ${JSON.stringify(result.errors)}`);
  return result.data?.ordersCount?.count ?? 0;
}

function serializeProgress(cursor) {
  if (!cursor) return { active: false, cursor: null, runPhase: null, runTotal: 0, runProcessed: 0, runCreated: 0, runRetried: 0, runSuccessful: 0, runSkipped: 0, runFailed: 0 };
  return {
    active: Boolean(cursor.scanStartedAt),
    cursor: cursor.scanStartedAt ? (cursor.scanMaxShopifyOrderId || cursor.lastOrderId) : cursor.lastOrderId,
    runPhase: cursor.runPhase,
    runTotal: cursor.runTotal,
    runProcessed: cursor.runProcessed,
    runCreated: cursor.runCreated,
    runRetried: cursor.runRetried,
    runSuccessful: cursor.runSuccessful,
    runSkipped: cursor.runSkipped,
    runFailed: cursor.runFailed,
    runLastError: cursor.runLastError,
    runStartedAt: cursor.scanStartedAt,
  };
}

async function fetchOrdersPage(url, accessToken) {
  let response;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    response = await fetch(url, { headers: { Accept: "application/json", "X-Shopify-Access-Token": accessToken } });
    if (response.status !== 429) break;
    await new Promise((resolve) => setTimeout(resolve, Number(response.headers.get("Retry-After") || 2) * 1000));
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.errors || `Shopify orders request failed with HTTP ${response.status}`);
  const nextLink = response.headers.get("Link")?.split(",").find((part) => part.includes('rel="next"'));
  return { orders: body.orders || [], nextUrl: nextLink?.match(/<([^>]+)>/)?.[1] || null };
}

async function processOrderRecord({ record, shopifyOrder, shop, retry }) {
  const claim = await prisma.orderSync.updateMany({
    where: { id: record.id, status: retry ? "FAILED" : "PENDING", netsuiteOrderId: null },
    data: { status: "PROCESSING", webhookPayload: shopifyOrder },
  });
  if (!claim.count) return { outcome: "skipped", retried: false };
  try {
    const { admin } = await unauthenticated.admin(shop);
    if (await getOrderSource(admin, shopifyOrder.id) === "NETSUITE") {
      await prisma.orderSync.update({ where: { id: record.id }, data: { status: "SKIPPED" } });
      return { outcome: "skipped", retried: false };
    }
    const netsuiteOrderId = await processShopifyOrder(record.id, { shopifyOrder });
    await prisma.orderSync.update({ where: { id: record.id }, data: { status: "SUCCESS", netsuiteOrderId, errorMessage: null } });
    return { outcome: "successful", retried: retry };
  } catch (error) {
    const failed = await prisma.orderSync.updateMany({
      where: { id: record.id, status: "PROCESSING", netsuiteOrderId: null },
      data: { status: "FAILED", errorMessage: error.message },
    });
    if (failed.count) {
      await prisma.orderSyncLog.create({
        data: { orderSyncId: record.id, sourceSystem: "SHOPIFY", direction: "SHOPIFY_TO_NETSUITE", eventType: "CREATE", status: "FAILED", message: error.message, errorPayload: { message: error.message } },
      });
    }
    console.error(`${LOG} Order processing failed`, JSON.stringify({ shopifyOrderId: record.shopifyOrderId, orderSyncId: record.id, error: error.message }));
    return { outcome: "failed", retried: retry };
  }
}

function hasResyncSkipTag(order) {
  const tags = Array.isArray(order?.tags) ? order.tags : String(order?.tags || "").split(",");
  return tags.some((tag) => ["RESYNC_SKIP", "SKIP"].includes(String(tag).trim().toUpperCase()));
}
