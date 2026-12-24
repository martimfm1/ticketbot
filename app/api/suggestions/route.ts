import { NextResponse } from "next/server";

import { requireSession } from "@/lib/auth/require-session";
import { assertGuildAccess } from "@/lib/discord/guild-access";
import { isValidDiscordId } from "@/lib/discord/validation";
import { isSameOrigin } from "@/lib/security/request-origin";
import { supabaseServer } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const VALID_STATUSES = new Set(["approved", "rejected"]);

export async function PATCH(req: Request) {
  try {
    if (!isSameOrigin(req)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const session = await requireSession();
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const messageId = (body as Record<string, unknown>).message_id;
    const guildId = (body as Record<string, unknown>).guild_id;
    const status = typeof (body as Record<string, unknown>).status === "string"
      ? ((body as Record<string, unknown>).status as string).trim().toLowerCase()
      : "";

    if (!isValidDiscordId(messageId) || !isValidDiscordId(guildId) || !VALID_STATUSES.has(status)) {
      return NextResponse.json({ error: "Invalid suggestion update" }, { status: 400 });
    }

    await assertGuildAccess(session, guildId);

    const { data, error } = await supabaseServer
      .from("suggestions")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("message_id", messageId)
      .eq("guild_id", guildId)
      .select("message_id")
      .maybeSingle();

    if (error) throw error;
    if (!data) return NextResponse.json({ error: "Suggestion not found" }, { status: 404 });

    return NextResponse.json({ success: true, status }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Response) return error;
    console.error("[suggestions]", error);

    const message = error instanceof Error ? error.message : "";
    const status =
      message === "UNAUTHORIZED" ? 401 :
      message === "GUILD_ACCESS_DENIED" || message === "INVALID_REQUEST_ORIGIN" ? 403 : 500;

    return NextResponse.json(
      { error: status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Failed to update suggestion" },
      { status },
    );
  }
}
