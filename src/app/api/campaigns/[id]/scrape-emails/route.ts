import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { leads, campaigns } from "@/lib/db/schema";
import { eq, and, isNull, or } from "drizzle-orm";
import { runActorAndCollect } from "@/lib/apify/runner";
import { leadEmitter } from "@/lib/events/emitter";

const ACTOR_ID = "vdrmota/contact-info-scraper";
const BATCH_SIZE = 5; // run vdrmota in batches to avoid huge Apify runs
const MAX_REQUESTS_PER_URL = 5;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const campaignId = parseInt(id);
  const db = getDb();

  const campaign = db.select().from(campaigns).where(eq(campaigns.id, campaignId)).get();
  if (!campaign) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // Find all leads that have a website but no email
  const targets = db.select().from(leads)
    .where(and(
      eq(leads.campaignId, campaignId),
      or(isNull(leads.email), eq(leads.email, "")),
    ))
    .all()
    .filter((l) => l.website && l.website.trim() !== "");

  if (targets.length === 0) {
    return NextResponse.json({ message: "No leads with websites but missing emails found.", updated: 0 });
  }

  let updated = 0;
  let processed = 0;

  // Process in batches
  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const batch = targets.slice(i, i + BATCH_SIZE);

    const startUrls = batch.map((l) => ({
      url: l.website!.startsWith("http") ? l.website! : `https://${l.website}`,
    }));

    try {
      const result = await runActorAndCollect(ACTOR_ID, {
        startUrls,
        maxRequestsPerStartUrl: MAX_REQUESTS_PER_URL,
      }, campaignId);

      if (result.status === "SUCCEEDED") {
        // Map results back to leads by matching the source URL
        for (const item of result.items) {
          const itemUrl = String(item.url || item.domain || "").replace(/^https?:\/\/(www\.)?/, "").split("/")[0].toLowerCase();
          if (!itemUrl) continue;

          // Find email(s) in the result
          const emails: string[] = [];
          if (item.emails && Array.isArray(item.emails)) {
            emails.push(...(item.emails as string[]));
          }
          if (item.email && typeof item.email === "string") {
            emails.push(item.email);
          }
          // Also look inside socialMedia / contactInfo fields
          const raw = JSON.stringify(item);
          const emailMatches = raw.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g) || [];
          emails.push(...emailMatches);

          // Deduplicate and filter out noreply/info@ style addresses only if we have better ones
          const cleanEmails = [...new Set(emails.map((e) => e.toLowerCase().trim()))].filter(Boolean);
          if (cleanEmails.length === 0) continue;
          const bestEmail = cleanEmails.find((e) => !e.startsWith("noreply") && !e.startsWith("no-reply")) || cleanEmails[0];

          // Match back to a lead in this batch by comparing website hostname
          const matchedLead = batch.find((l) => {
            const leadHost = (l.website || "").replace(/^https?:\/\/(www\.)?/, "").split("/")[0].toLowerCase();
            return itemUrl === leadHost || leadHost.includes(itemUrl) || itemUrl.includes(leadHost);
          });

          if (matchedLead && bestEmail) {
            db.update(leads)
              .set({ email: bestEmail, updatedAt: new Date().toISOString() })
              .where(eq(leads.id, matchedLead.id))
              .run();
            updated++;
            leadEmitter.emit("lead:status-changed", {
              leadId: matchedLead.id,
              campaignId,
              status: matchedLead.status,
            });
          }
        }
      }
    } catch (err) {
      console.error(`[scrape-emails] Batch ${i}–${i + BATCH_SIZE} failed:`, err);
    }

    processed += batch.length;
  }

  return NextResponse.json({
    message: `Scraped ${processed} websites, found emails for ${updated} leads.`,
    processed,
    updated,
    total: targets.length,
  });
}
