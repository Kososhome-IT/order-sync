import prisma from "../db.server";
import { authenticate, sessionStorage, unauthenticated } from "../shopify.server";
import { processShopifyOrder } from "../services/netsuite/orderSync.service";
import { getOrderSource } from "../services/shopify/orderSource.service";
import { json } from "../utils/jsonResponse";
import { SHOPIFY_CONFIG } from "../constants/integrationConfig";

const LOG = "[ORDER RESYNC]";
const PAGE_SIZE = 250;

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
  console.log(`${LOG} Started`, JSON.stringify({ shop, startedAt: startedAt.toISOString() }));

  try {
    const [failedCreateLogs, successfulCreateLogs] = await Promise.all([
      prisma.orderSyncLog.findMany({
        where: {
          eventType: { in: ["CREATE", "ORDER_CREATE"] },
          status: "FAILED",
          orderSync: { status: "FAILED", netsuiteOrderId: null },
        },
        select: { orderSyncId: true },
        distinct: ["orderSyncId"],
      }),
      prisma.orderSyncLog.findMany({
        where: {
          eventType: { in: ["CREATE", "ORDER_CREATE"] },
          status: "SUCCESS",
          orderSync: { status: "FAILED", netsuiteOrderId: null },
        },
        select: { orderSyncId: true },
        distinct: ["orderSyncId"],
      }),
    ]);
    const successfulCreateIds = new Set(successfulCreateLogs.map((log) => log.orderSyncId));
    const failedCreateIds = new Set(
      failedCreateLogs.map((log) => log.orderSyncId).filter((id) => !successfulCreateIds.has(id))
    );

    let nextUrl = `https://${shop}/admin/api/${SHOPIFY_CONFIG.apiVersions.adminRest}/orders.json?status=any&limit=${PAGE_SIZE}`;
    let pageNumber = 0;

    while (nextUrl) {
      pageNumber += 1;
      const page = await fetchOrdersPage(nextUrl, session.accessToken);
      console.log(`${LOG} Shopify page fetched`, JSON.stringify({ page: pageNumber, count: page.orders.length }));

      for (const shopifyOrder of page.orders) {
        summary.checked += 1;
        const shopifyOrderId = String(shopifyOrder.id);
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

        if (!record) {
          summary.failed += 1;
          console.error(`${LOG} Could not create or find OrderSync`, JSON.stringify({ shopifyOrderId }));
          continue;
        }

        const isNew = createdThisRun;
        const shouldRetry = record.status === "FAILED" && !record.netsuiteOrderId && failedCreateIds.has(record.id);
        if (!isNew && !shouldRetry) {
          summary.skipped += 1;
          continue;
        }

        // Conditional update is the lock: only one webhook/admin run can claim this order.
        const claim = await prisma.orderSync.updateMany({
          where: {
            id: record.id,
            status: shouldRetry ? "FAILED" : "PENDING",
            netsuiteOrderId: null,
          },
          data: { status: "PROCESSING", webhookPayload: shopifyOrder },
        });
        if (!claim.count) {
          summary.skipped += 1;
          continue;
        }

        try {
          const { admin } = await unauthenticated.admin(shop);
          const source = await getOrderSource(admin, shopifyOrder.id);
          if (source === "NETSUITE") {
            await prisma.orderSync.update({ where: { id: record.id }, data: { status: "SKIPPED" } });
            summary.skipped += 1;
            continue;
          }

          if (shouldRetry) summary.retried += 1;
          const netsuiteOrderId = await processShopifyOrder(record.id, { shopifyOrder });
          await prisma.orderSync.update({
            where: { id: record.id },
            data: { status: "SUCCESS", netsuiteOrderId, errorMessage: null },
          });
          summary.successful += 1;
        } catch (error) {
          summary.failed += 1;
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
          console.error(`${LOG} Order processing failed`, JSON.stringify({ shopifyOrderId, orderSyncId: record.id, error: error.message }));
        }
      }

      console.log(`${LOG} Progress`, JSON.stringify({ page: pageNumber, ...summary }));
      nextUrl = page.nextUrl;
    }

    const completedAt = new Date();
    console.log(`${LOG} Completed`, JSON.stringify({ ...summary, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString() }));
    return json({ success: true, summary, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString() });
  } catch (error) {
    console.error(`${LOG} Run failed`, JSON.stringify({ ...summary, error: error.message }));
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
