import "server-only";
import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { apifyRuns, campaigns, leads } from "@/lib/db/schema";
import { eq, and } from "drizzle-orm";
import { normalizeSingleItem } from "@/lib/apify/normalizer";
import { getDefaultAIProvider, type AIProvider } from "@/lib/ai/provider";
import { leadEmitter } from "@/lib/events/emitter";

const APIFY_BASE_URL = "https://api.apify.com/v2";

function getToken(): string {
  const token = process.env.APIFY_TOKEN;
  if (!token) throw new Error("APIFY_TOKEN not configured");
  return token;
}

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const campaignId = parseInt(id);
  if (isNaN(campaignId)) {
    return NextResponse.json({ error: "Invalid campaign ID" }, { status: 400 });
  }

  const db = getDb();
  const token = getToken();

  // Find all stuck "running" runs for this campaign
  const stuckRuns = db
    .select()
    .from(apifyRuns)
    .where(and(eq(apifyRuns.campaignId, campaignId), eq(apifyRuns.status, "running")))
    .all();

  if (stuckRuns.length === 0) {
    return NextResponse.json({ rescued: 0, message: "No stuck runs found" });
  }

  const campaign = db.select().from(campaigns).where(eq(campaigns.id, campaignId)).get();
  const provider: AIProvider = (campaign?.aiProvider as AIProvider) ?? getDefaultAIProvider();

  let totalRescued = 0;
  let totalDeduplicated = 0;
  const runSummaries: { runId: string; apifyStatus: string; itemsFetched: number; inserted: number }[] = [];

  for (const run of stuckRuns) {
    try {
      // Check actual Apify status
      const statusRes = await fetch(`${APIFY_BASE_URL}/actor-runs/${run.runId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      let apifyStatus = "UNKNOWN";
      let datasetId = run.datasetId;

      if (statusRes.ok) {
        const statusData = await statusRes.json();
        apifyStatus = statusData.data?.status ?? "UNKNOWN";
        datasetId = datasetId || statusData.data?.defaultDatasetId;
      }

      // Fetch whatever items are in the dataset (even if still running)
      let items: Record<string, unknown>[] = [];
      if (datasetId) {
        const itemsRes = await fetch(
          `${APIFY_BASE_URL}/datasets/${datasetId}/items?limit=1000&format=json`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (itemsRes.ok) {
          items = await itemsRes.json();
        }
      }

      // Process and insert items as leads
      let inserted = 0;
      let deduplicated = 0;

      for (let i = 0; i < items.length; i++) {
        const { lead } = await normalizeSingleItem(
          run.actorId,
          items[i],
          campaignId,
          run.runId,
          provider
        );

        let existing = false;
        if (lead.website) {
          const found = db.select().from(leads).where(
            and(eq(leads.campaignId, campaignId), eq(leads.website, lead.website))
          ).get();
          if (found) existing = true;
        }
        if (!existing && lead.email) {
          const found = db.select().from(leads).where(
            and(eq(leads.campaignId, campaignId), eq(leads.email, lead.email))
          ).get();
          if (found) existing = true;
        }

        if (existing) {
          deduplicated++;
          continue;
        }

        const insertedRow = db.insert(leads).values(lead).returning().get();
        inserted++;

        leadEmitter.emit("lead:discovered", {
          leadId: insertedRow.id,
          campaignId,
          displayName: insertedRow.displayName,
          email: insertedRow.email,
          phone: insertedRow.phone,
          website: insertedRow.website,
          status: insertedRow.status,
          rawData: insertedRow.rawData as Record<string, unknown> | null,
          mappedData: insertedRow.mappedData as Record<string, unknown> | null,
          createdAt: insertedRow.createdAt,
          source: run.actorId,
          index: i + 1,
          totalItems: items.length,
        });
      }

      // Mark the run as rescued/done in the DB regardless of Apify status
      const finalStatus =
        apifyStatus === "SUCCEEDED" ? "succeeded" :
        apifyStatus === "FAILED" || apifyStatus === "ABORTED" ? "failed" :
        "succeeded"; // treat still-running as rescued/done from our side

      db.update(apifyRuns)
        .set({
          status: finalStatus,
          datasetId: datasetId ?? null,
          resultCount: items.length,
          finishedAt: new Date().toISOString(),
        })
        .where(eq(apifyRuns.runId, run.runId))
        .run();

      totalRescued += inserted;
      totalDeduplicated += deduplicated;
      runSummaries.push({ runId: run.runId, apifyStatus, itemsFetched: items.length, inserted });

    } catch (err) {
      // Mark the run as failed so it stops showing as "running"
      db.update(apifyRuns)
        .set({ status: "failed", finishedAt: new Date().toISOString() })
        .where(eq(apifyRuns.runId, run.runId))
        .run();
      runSummaries.push({ runId: run.runId, apifyStatus: "ERROR", itemsFetched: 0, inserted: 0 });
    }
  }

  leadEmitter.emit("campaign:discovery-completed", {
    campaignId,
    totalInserted: totalRescued,
    totalDeduplicated,
  });

  return NextResponse.json({
    rescued: totalRescued,
    deduplicated: totalDeduplicated,
    runs: runSummaries,
  });
}
