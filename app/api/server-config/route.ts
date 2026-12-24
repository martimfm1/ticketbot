import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";

import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { supabaseServer } from "@/lib/supabase";
import { assertGuildAccess } from "@/lib/discord/guild-access";
import { planHasFeature } from "@/lib/billing/entitlements";
import { TicketStripeService } from "@/services/billing/ticket-stripe.service";
import { isSameOrigin } from "@/lib/security/request-origin";

const SNOWFLAKE = /^\\d{17,20}$/;
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;
const MAX_SECURITY_CONFIG_LENGTH = 12_000;

function cleanSnowflake(value: unknown): string | null {
  const normalized = value == null ? "" : String(value).trim();
  return SNOWFLAKE.test(normalized) ? normalized : null;
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (value == null) return null;
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\\u0000/g, "").trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 2_000;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) {
    return value.length <= 50 && value.every((item) => isSafeJsonValue(item, depth + 1));
  }
  if (!isRecord(value)) return false;

  const entries = Object.entries(value);
  return entries.length <= 40 && entries.every(([key, item]) =>
    /^[a-zA-Z0-9_-]{1,64}$/.test(key) &&
    !["__proto__", "prototype", "constructor"].includes(key) &&
    isSafeJsonValue(item, depth + 1)
  );
}

function cleanCustomization(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};

  const output: Record<string, unknown> = {};
  const textFields: Record<string, number> = {
    panelTitle: 256,
    panelDescription: 4000,
    panelFooter: 2048,
    panelButtonLabel: 80,
    panelButtonEmoji: 16,
    ticketTitle: 256,
    ticketDescription: 4000,
    ticketFooter: 2048,
    welcomeMessage: 2000,
    modalTitle: 45,
    modalSubjectLabel: 45,
    modalSubjectPlaceholder: 100,
    channelPrefix: 20,
  };

  for (const [key, maxLength] of Object.entries(textFields)) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "string") continue;
    output[key] = cleanText(value[key], maxLength);
  }

  for (const key of ["panelColor", "ticketColor"]) {
    if (value[key] === undefined) continue;
    const color = cleanText(value[key], 7);
    if (color && HEX_COLOR.test(color)) output[key] = color.toUpperCase();
  }

  if (
    value.panelButtonStyle !== undefined &&
    ["secondary", "primary", "success", "danger"].includes(String(value.panelButtonStyle))
  ) {
    output.panelButtonStyle = String(value.panelButtonStyle);
  }

  for (const key of ["mentionSupport", "allowUserAttachments"]) {
    if (typeof value[key] === "boolean") output[key] = value[key];
  }

  return output;
}

export async function POST(req: Request) {
  try {
    if (!isSameOrigin(req)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = await req.json().catch(() => null);
    if (!isRecord(body)) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const guildId = cleanSnowflake(body.guild_id);
    if (!guildId) {
      return NextResponse.json({ error: "Guild ID obrigatório" }, { status: 400 });
    }

    await assertGuildAccess(session, guildId);

    for (const key of ["ticket_category_id", "admin_role_id", "ticket_role_id", "transcript_channel_id"]) {
      const value = body[key];
      if (value !== undefined && value !== null && value !== "" && !SNOWFLAKE.test(String(value))) {
        return NextResponse.json({ error: `Invalid ${key}` }, { status: 400 });
      }
    }

    if (body.admin_role_name !== undefined && typeof body.admin_role_name !== "string") {
      return NextResponse.json({ error: "Invalid admin role name" }, { status: 400 });
    }

    if (body.language !== undefined && !["en", "pt-PT", "pt-BR"].includes(String(body.language))) {
      return NextResponse.json({ error: "Invalid language" }, { status: 400 });
    }

    let securityConfig: Record<string, unknown> | undefined;
    if (body.security_config !== undefined) {
      if (
        !isRecord(body.security_config) ||
        JSON.stringify(body.security_config).length > MAX_SECURITY_CONFIG_LENGTH ||
        !isSafeJsonValue(body.security_config)
      ) {
        return NextResponse.json({ error: "Invalid security configuration" }, { status: 400 });
      }
      securityConfig = body.security_config;
    }

    let customization: Record<string, unknown> | undefined;
    if (body.ticket_panel_config !== undefined) {
      if (!isRecord(body.ticket_panel_config)) {
        return NextResponse.json({ error: "Invalid panel configuration" }, { status: 400 });
      }
      const plan = await TicketStripeService.getEffectivePlan(guildId);
      if (!planHasFeature(plan, "custom_branding")) {
        return NextResponse.json(
          { error: "A personalização de painéis requer um plano com custom branding." },
          { status: 402 },
        );
      }
      customization = cleanCustomization(body.ticket_panel_config);
    }

    const payload: Record<string, unknown> = { guild_id: guildId };
    if (body.ticket_category_id !== undefined) payload.ticket_category_id = cleanSnowflake(body.ticket_category_id);
    if (body.admin_role_name !== undefined) payload.admin_role_name = cleanText(body.admin_role_name, 100);
    if (body.admin_role_id !== undefined) payload.admin_role_id = cleanSnowflake(body.admin_role_id);
    if (body.ticket_role_id !== undefined) payload.ticket_role_id = cleanSnowflake(body.ticket_role_id);
    if (body.transcript_channel_id !== undefined) payload.transcript_channel_id = cleanSnowflake(body.transcript_channel_id);
    if (body.language !== undefined) payload.language = body.language;
    if (customization !== undefined) payload.ticket_panel_config = customization;

    const { error } = await supabaseServer.from("servers").upsert(payload, { onConflict: "guild_id" });
    if (error) throw error;

    if (securityConfig !== undefined) {
      const { error: securityError } = await supabaseServer
        .from("security_configs")
        .upsert(
          { guild_id: guildId, config: securityConfig, updated_at: new Date().toISOString() },
          { onConflict: "guild_id" },
        );
      if (securityError) throw securityError;
    }

    return NextResponse.json(
      { success: true, guildId },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[server-config]", error);
    const message = error instanceof Error ? error.message : "Server error";
    const status =
      message === "UNAUTHORIZED" ? 401 :
      message === "GUILD_ACCESS_DENIED" || message === "INVALID_REQUEST_ORIGIN" ? 403 : 500;
    return NextResponse.json(
      { error: status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : "Failed to update server configuration" },
      { status },
    );
  }
}
