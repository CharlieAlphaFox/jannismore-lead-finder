import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { leads, campaigns } from "@/lib/db/schema";
import { eq } from "drizzle-orm";

/**
 * Escapes a value for CSV:
 * - Wraps in double quotes if the value contains commas, quotes, or newlines
 * - Prefixes formula-triggering characters (=, +, -, @) with a tab so Excel
 *   doesn't interpret phone numbers like +254... as formulas
 */
function escapeCsv(value: unknown): string {
  if (value == null) return "";
  let str = String(value)
    .replace(/\r\n/g, " ")
    .replace(/\n/g, " ")
    .replace(/\r/g, " ");

  // Prevent Excel formula injection
  if (str.match(/^[=+\-@]/)) {
    str = "\t" + str;
  }

  if (str.includes('"') || str.includes(",") || str.includes("\t")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function csvRow(values: unknown[]): string {
  return values.map(escapeCsv).join(",");
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = getDb();

  const campaign = db.select().from(campaigns).where(eq(campaigns.id, parseInt(id))).get();
  if (!campaign) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const url = new URL(req.url);
  const statusFilter = url.searchParams.get("status");

  const allLeads = db
    .select()
    .from(leads)
    .where(eq(leads.campaignId, parseInt(id)))
    .all()
    .filter((l) => !statusFilter || l.status === statusFilter);

  const headerRow = csvRow([
    "ID", "Name", "Email", "Phone", "Website", "Country",
    "City", "Address", "Category", "Status", "Score",
    "Google Maps Rating", "Reviews Count", "Google Place ID",
    "Source", "Added At",
  ]);

  const dataRows = allLeads.map((lead) => {
    const raw = (lead.rawData as Record<string, unknown>) ?? {};
    const mapped = (lead.mappedData as Record<string, unknown>) ?? {};

    const name     = lead.displayName || raw.title     || mapped.displayName || "";
    const email    = lead.email        || raw.email    || mapped.email        || "";
    const phone    = lead.phone        || raw.phone    || raw.phoneUnformatted || mapped.phone || "";
    const website  = lead.website      || raw.website  || mapped.website      || "";
    const country  = lead.country      || raw.countryCode || mapped.country   || "";
    const city     = raw.city          || mapped.city  || "";
    const address  = raw.address       || mapped.address || "";
    const category = Array.isArray(raw.categories)
      ? (raw.categories as string[]).join("; ")
      : String(raw.categoryName ?? "");
    const rating      = raw.totalScore    ?? "";
    const reviewCount = raw.reviewsCount  ?? "";
    const placeId     = raw.placeId       ?? "";

    return csvRow([
      lead.id, name, email, phone, website, country, city, address,
      category, lead.status, lead.score ?? "", rating, reviewCount,
      placeId, lead.source, lead.createdAt,
    ]);
  });

  // BOM (\uFEFF) so Excel auto-detects UTF-8 encoding (accented chars, etc.)
  const csv = "\uFEFF" + headerRow + "\r\n" + dataRows.join("\r\n");

  const safeName = campaign.name.replace(/[^a-z0-9]/gi, "_");
  const date = new Date().toISOString().slice(0, 10);
  const filename = `${safeName}_leads_${date}.csv`;

  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}
