import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { leads, leadPersonalization } from "@/lib/db/schema";
import { inArray } from "drizzle-orm";

export async function POST(req: NextRequest) {
  const { ids } = await req.json() as { ids: number[] };

  if (!Array.isArray(ids) || ids.length === 0) {
    return NextResponse.json({ error: "No ids provided" }, { status: 400 });
  }

  const db = getDb();

  // Delete personalization records first (FK)
  db.delete(leadPersonalization).where(inArray(leadPersonalization.leadId, ids)).run();
  // Delete the leads
  db.delete(leads).where(inArray(leads.id, ids)).run();

  return NextResponse.json({ deleted: ids.length });
}
