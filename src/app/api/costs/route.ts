import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { leads, campaigns, apifyRuns, llmCosts } from "@/lib/db/schema";
import { sql, eq, inArray, notInArray } from "drizzle-orm";

const ENRICHED_STATUSES = ["qualified", "converted", "declined", "archived"] as const;
const UNENRICHED_STATUSES = ["new", "enriching"] as const;

export async function GET() {
  const db = getDb();

  const totalApifyCost =
    db.select({ total: sql<number>`COALESCE(SUM(${apifyRuns.costUsd}), 0)` })
      .from(apifyRuns).get()?.total ?? 0;

  const leadLlmCost =
    db.select({ total: sql<number>`COALESCE(SUM(${leads.llmCostUsd}), 0)` })
      .from(leads).get()?.total ?? 0;

  const miscLlmCost =
    db.select({ total: sql<number>`COALESCE(SUM(${llmCosts.costUsd}), 0)` })
      .from(llmCosts).get()?.total ?? 0;

  const totalLlmCost = leadLlmCost + miscLlmCost;
  const totalCost = totalApifyCost + totalLlmCost;

  const leadLlmByProvider = db
    .select({
      provider: campaigns.aiProvider,
      cost: sql<number>`COALESCE(SUM(${leads.llmCostUsd}), 0)`,
      inputTokens: sql<number>`COALESCE(SUM(${leads.llmInputTokens}), 0)`,
      outputTokens: sql<number>`COALESCE(SUM(${leads.llmOutputTokens}), 0)`,
    })
    .from(leads)
    .innerJoin(campaigns, eq(leads.campaignId, campaigns.id))
    .groupBy(campaigns.aiProvider)
    .all();

  const miscLlmByModel = db
    .select({
      provider: llmCosts.provider,
      model: llmCosts.model,
      cost: sql<number>`COALESCE(SUM(${llmCosts.costUsd}), 0)`,
      inputTokens: sql<number>`COALESCE(SUM(${llmCosts.inputTokens}), 0)`,
      outputTokens: sql<number>`COALESCE(SUM(${llmCosts.outputTokens}), 0)`,
    })
    .from(llmCosts)
    .groupBy(llmCosts.provider, llmCosts.model)
    .all();

  const providerModelMap: Record<string, string> = {
    openai: "gpt-4o",
    anthropic: "claude-sonnet-4-20250514",
  };

  const byModel: Record<string, { cost: number; inputTokens: number; outputTokens: number }> = {};
  for (const row of leadLlmByProvider) {
    const model = providerModelMap[row.provider ?? "openai"] ?? "unknown";
    if (!byModel[model]) byModel[model] = { cost: 0, inputTokens: 0, outputTokens: 0 };
    byModel[model].cost += row.cost;
    byModel[model].inputTokens += row.inputTokens;
    byModel[model].outputTokens += row.outputTokens;
  }
  for (const row of miscLlmByModel) {
    const model = row.model;
    if (!byModel[model]) byModel[model] = { cost: 0, inputTokens: 0, outputTokens: 0 };
    byModel[model].cost += row.cost;
    byModel[model].inputTokens += row.inputTokens;
    byModel[model].outputTokens += row.outputTokens;
  }

  const allCampaigns = db.select({ id: campaigns.id, name: campaigns.name }).from(campaigns).all();
  const byCampaign = allCampaigns.map((c) => {
    const apifyCost =
      db.select({ total: sql<number>`COALESCE(SUM(${apifyRuns.costUsd}), 0)` })
        .from(apifyRuns).where(eq(apifyRuns.campaignId, c.id)).get()?.total ?? 0;

    const llmLeadCost =
      db.select({ total: sql<number>`COALESCE(SUM(${leads.llmCostUsd}), 0)` })
        .from(leads).where(eq(leads.campaignId, c.id)).get()?.total ?? 0;

    const llmMiscCost =
      db.select({ total: sql<number>`COALESCE(SUM(${llmCosts.costUsd}), 0)` })
        .from(llmCosts).where(eq(llmCosts.campaignId, c.id)).get()?.total ?? 0;

    const campaignLlmCost = llmLeadCost + llmMiscCost;
    return {
      campaignId: c.id,
      campaignName: c.name,
      apifyCost: round(apifyCost),
      llmCost: round(campaignLlmCost),
      totalCost: round(apifyCost + campaignLlmCost),
    };
  });

  // --- Per-lead cost breakdown: enriched vs non-enriched ---
  const enrichedLeads = db.select({
    count: sql<number>`count(*)`,
    totalLlm: sql<number>`COALESCE(SUM(${leads.llmCostUsd}), 0)`,
    totalApify: sql<number>`COALESCE(SUM(${leads.apifyCostUsd}), 0)`,
    discoveryLlm: sql<number>`COALESCE(SUM(${leads.discoveryLlmCostUsd}), 0)`,
    discoveryApify: sql<number>`COALESCE(SUM(${leads.discoveryApifyCostUsd}), 0)`,
  }).from(leads).where(inArray(leads.status, [...ENRICHED_STATUSES])).get() ?? { count: 0, totalLlm: 0, totalApify: 0, discoveryLlm: 0, discoveryApify: 0 };

  const unenrichedLeads = db.select({
    count: sql<number>`count(*)`,
    totalLlm: sql<number>`COALESCE(SUM(${leads.llmCostUsd}), 0)`,
    totalApify: sql<number>`COALESCE(SUM(${leads.apifyCostUsd}), 0)`,
  }).from(leads).where(inArray(leads.status, [...UNENRICHED_STATUSES])).get() ?? { count: 0, totalLlm: 0, totalApify: 0 };

  const enrichedCount = enrichedLeads.count;
  const enrichedTotal = enrichedLeads.totalLlm + enrichedLeads.totalApify;
  const enrichedDiscovery = enrichedLeads.discoveryLlm + enrichedLeads.discoveryApify;
  const enrichedEnrichmentOnly = enrichedTotal - enrichedDiscovery;

  const unenrichedCount = unenrichedLeads.count;
  const unenrichedTotal = unenrichedLeads.totalLlm + unenrichedLeads.totalApify;

  // Per-campaign enriched vs non-enriched breakdown
  const perLeadByCampaign = allCampaigns.map((c) => {
    const eRow = db.select({
      count: sql<number>`count(*)`,
      total: sql<number>`COALESCE(SUM(${leads.llmCostUsd} + ${leads.apifyCostUsd}), 0)`,
      discoveryTotal: sql<number>`COALESCE(SUM(${leads.discoveryLlmCostUsd} + ${leads.discoveryApifyCostUsd}), 0)`,
    }).from(leads).where(sql`${leads.campaignId} = ${c.id} AND ${leads.status} IN ('qualified','converted','declined','archived')`).get()
      ?? { count: 0, total: 0, discoveryTotal: 0 };

    const uRow = db.select({
      count: sql<number>`count(*)`,
      total: sql<number>`COALESCE(SUM(${leads.llmCostUsd} + ${leads.apifyCostUsd}), 0)`,
    }).from(leads).where(sql`${leads.campaignId} = ${c.id} AND ${leads.status} IN ('new','enriching')`).get()
      ?? { count: 0, total: 0 };

    return {
      campaignId: c.id,
      campaignName: c.name,
      enrichedCount: eRow.count,
      enrichedCostTotal: round(eRow.total),
      enrichedCostPerLead: eRow.count > 0 ? round(eRow.total / eRow.count) : 0,
      enrichedDiscoveryCostPerLead: eRow.count > 0 ? round(eRow.discoveryTotal / eRow.count) : 0,
      enrichedEnrichmentCostPerLead: eRow.count > 0 ? round((eRow.total - eRow.discoveryTotal) / eRow.count) : 0,
      unenrichedCount: uRow.count,
      unenrichedCostTotal: round(uRow.total),
      unenrichedCostPerLead: uRow.count > 0 ? round(uRow.total / uRow.count) : 0,
    };
  });

  const byOperation = db
    .select({
      operation: llmCosts.operation,
      cost: sql<number>`COALESCE(SUM(${llmCosts.costUsd}), 0)`,
      count: sql<number>`count(*)`,
    })
    .from(llmCosts)
    .groupBy(llmCosts.operation)
    .all();

  const recentRuns = db
    .select()
    .from(apifyRuns)
    .orderBy(sql`${apifyRuns.startedAt} DESC`)
    .limit(20)
    .all();

  return NextResponse.json({
    perLeadCosts: {
      enriched: {
        count: enrichedCount,
        costPerLead: enrichedCount > 0 ? round(enrichedTotal / enrichedCount) : 0,
        discoveryPerLead: enrichedCount > 0 ? round(enrichedDiscovery / enrichedCount) : 0,
        enrichmentPerLead: enrichedCount > 0 ? round(enrichedEnrichmentOnly / enrichedCount) : 0,
        totalSpend: round(enrichedTotal),
      },
      unenriched: {
        count: unenrichedCount,
        costPerLead: unenrichedCount > 0 ? round(unenrichedTotal / unenrichedCount) : 0,
        totalSpend: round(unenrichedTotal),
      },
    },
    perLeadByCampaign,
    totals: {
      apifyCost: round(totalApifyCost),
      llmCost: round(totalLlmCost),
      totalCost: round(totalCost),
    },
    byModel: Object.entries(byModel).map(([model, data]) => ({
      model,
      cost: round(data.cost),
      inputTokens: data.inputTokens,
      outputTokens: data.outputTokens,
    })),
    byCampaign,
    byOperation: byOperation.map((o) => ({
      operation: o.operation,
      cost: round(o.cost),
      count: o.count,
    })),
    recentRuns: recentRuns.map((r) => ({
      id: r.id,
      actorId: r.actorId,
      campaignId: r.campaignId,
      status: r.status,
      costUsd: r.costUsd ? round(r.costUsd) : null,
      resultCount: r.resultCount,
      startedAt: r.startedAt,
    })),
  });
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}
