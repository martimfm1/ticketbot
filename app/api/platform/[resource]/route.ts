import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/app/api/auth/[...nextauth]/route";
import { assertGuildAccess } from "@/lib/discord/guild-access";
import { requireGuildFeature } from "@/lib/billing/require-feature";
import type { BillingFeature } from "@/lib/billing/entitlements";
import { isSameOrigin } from "@/lib/security/request-origin";
import { supabaseServer } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const RESOURCE_CONFIG = {
  forms: { table: "ticket_forms", feature: "ticket_forms", order: "sort_order", createdBy: false, updatedAt: true },
  teams: { table: "ticket_teams", feature: "teams", order: "created_at", createdBy: false, updatedAt: true },
  tags: { table: "ticket_tags", feature: "tags", order: "created_at", createdBy: false, updatedAt: false },
  "canned-responses": { table: "ticket_canned_responses", feature: "canned_responses", order: "created_at", createdBy: true, updatedAt: true },
  automations: { table: "ticket_automations", feature: "automations", order: "created_at", createdBy: true, updatedAt: true },
  sla: { table: "ticket_sla_policies", feature: "sla", order: "created_at", createdBy: false, updatedAt: true },
  knowledge: { table: "knowledge_articles", feature: "knowledge_base", order: "updated_at", createdBy: true, updatedAt: true },
  csat: { table: "ticket_csat", feature: "csat", order: "created_at", createdBy: false, updatedAt: false },
} as const satisfies Record<string, { table: string; feature: BillingFeature; order: string; createdBy: boolean; updatedAt: boolean }>;

type ResourceKey = keyof typeof RESOURCE_CONFIG;
type RouteContext = { params: Promise<{ resource: string }> };

class InvalidPayloadError extends Error {}

function jsonError(message: string, status = 500) {
  return NextResponse.json({ error: message }, { status });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateGuildId(value: unknown): value is string {
  return typeof value === "string" && /^\\d{17,20}$/.test(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSafeJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 5) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "string") return value.length <= 4_000;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length <= 100 && value.every((item) => isSafeJsonValue(item, depth + 1));
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 50 && entries.every(([key, item]) =>
    /^[a-zA-Z0-9_-]{1,64}$/.test(key) &&
    !["__proto__", "prototype", "constructor"].includes(key) &&
    isSafeJsonValue(item, depth + 1)
  );
}

function normalizeResourcePayload(
  resource: ResourceKey,
  input: Record<string, unknown>,
  creating: boolean,
): Record<string, unknown> {
  if (resource === "csat") throw new InvalidPayloadError("CSAT entries are read-only.");

  const inputKeys: Record<Exclude<ResourceKey, "csat">, string[]> = {
    forms: ["name", "description", "category_id", "support_role_id", "active", "sort_order"],
    teams: ["name", "description", "role_id", "active"],
    tags: ["name", "color"],
    "canned-responses": ["name", "title", "body", "category"],
    automations: ["name", "enabled", "trigger_type", "conditions", "actions"],
    sla: ["name", "priority", "first_response_minutes", "resolution_minutes", "warning_minutes", "escalation_role_id", "enabled"],
    knowledge: ["name", "title", "slug", "content", "source_url", "published"],
  };

  const allowed = new Set([...inputKeys[resource], "guildId", ...(creating ? [] : ["id"])]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) throw new InvalidPayloadError(`Field ${key} is not allowed for this resource.`);
  }

  const output: Record<string, unknown> = {};
  const putString = (
    key: string,
    maxLength: number,
    required = false,
    sourceKey = key,
    allowEmpty = false,
  ) => {
    const sourceExists = Object.prototype.hasOwnProperty.call(input, sourceKey);
    if (!sourceExists) {
      if (creating && required) throw new InvalidPayloadError(`${sourceKey} is required.`);
      return;
    }
    const value = input[sourceKey];
    if (value === null && !required) {
      output[key] = null;
      return;
    }
    if (typeof value !== "string" || value.length > maxLength) {
      throw new InvalidPayloadError(`Invalid ${sourceKey}.`);
    }
    const normalized = value.trim();
    if (required && !normalized) throw new InvalidPayloadError(`${sourceKey} is required.`);
    if (!allowEmpty && !required && normalized.length === 0) {
      output[key] = null;
      return;
    }
    output[key] = normalized;
  };
  const putBoolean = (key: string) => {
    if (!Object.prototype.hasOwnProperty.call(input, key)) return;
    if (typeof input[key] !== "boolean") throw new InvalidPayloadError(`Invalid ${key}.`);
    output[key] = input[key];
  };
  const putInteger = (key: string, min: number, max: number, required = false) => {
    if (!Object.prototype.hasOwnProperty.call(input, key)) {
      if (creating && required) throw new InvalidPayloadError(`${key} is required.`);
      return;
    }
    const value = input[key];
    if (value === null && !required) {
      output[key] = null;
      return;
    }
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
      throw new InvalidPayloadError(`Invalid ${key}.`);
    }
    output[key] = value;
  };
  const putSnowflake = (key: string) => {
    if (!Object.prototype.hasOwnProperty.call(input, key)) return;
    const value = input[key];
    if (value === null || value === "") {
      output[key] = null;
      return;
    }
    if (typeof value !== "string" || !/^\\d{17,20}$/.test(value)) {
      throw new InvalidPayloadError(`Invalid ${key}.`);
    }
    output[key] = value;
  };
  const putJsonArray = (key: string) => {
    if (!Object.prototype.hasOwnProperty.call(input, key)) return;
    if (!Array.isArray(input[key]) || !isSafeJsonValue(input[key])) {
      throw new InvalidPayloadError(`Invalid ${key}.`);
    }
    output[key] = input[key];
  };

  if (resource === "forms" || resource === "teams" || resource === "tags" || resource === "automations" || resource === "sla") {
    putString("name", 120, creating);
  }
  if (resource === "forms" || resource === "teams") putString("description", 2_000);
  if (resource === "forms") {
    putSnowflake("category_id");
    putSnowflake("support_role_id");
    putBoolean("active");
    putInteger("sort_order", 0, 10_000);
  }
  if (resource === "teams") {
    putSnowflake("role_id");
    putBoolean("active");
  }
  if (resource === "tags") {
    if (Object.prototype.hasOwnProperty.call(input, "color")) {
      const color = input.color;
      if (color !== null && (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color))) {
        throw new InvalidPayloadError("Invalid color.");
      }
      output.color = color === null ? null : (color as string).toUpperCase();
    }
  }
  if (resource === "canned-responses") {
    putString("title", 120, creating, "title", false);
    if (!Object.prototype.hasOwnProperty.call(input, "title") && Object.prototype.hasOwnProperty.call(input, "name")) {
      output.title = output.title ?? (input.name as string).trim();
    }
    putString("body", 8_000, creating, "body", true);
    putString("category", 80);
  }
  if (resource === "automations") {
    putBoolean("enabled");
    putString("trigger_type", 64, creating);
    if (output.trigger_type !== undefined && !/^[a-z][a-z0-9_.-]{1,63}$/i.test(String(output.trigger_type))) {
      throw new InvalidPayloadError("Invalid trigger_type.");
    }
    putJsonArray("conditions");
    putJsonArray("actions");
  }
  if (resource === "sla") {
    const priority = input.priority ?? (creating ? "normal" : undefined);
    if (priority !== undefined) {
      if (typeof priority !== "string" || !["low", "normal", "high", "urgent"].includes(priority)) {
        throw new InvalidPayloadError("Invalid priority.");
      }
      output.priority = priority;
    }
    putInteger("first_response_minutes", 1, 525_600, creating);
    putInteger("resolution_minutes", 1, 525_600, creating);
    putInteger("warning_minutes", 1, 525_600);
    putSnowflake("escalation_role_id");
    putBoolean("enabled");
  }
  if (resource === "knowledge") {
    putString("title", 200, creating, "title");
    if (!Object.prototype.hasOwnProperty.call(input, "title") && Object.prototype.hasOwnProperty.call(input, "name")) {
      putString("title", 200, creating, "name");
    }
    putString("content", 50_000, creating, "content", true);
    if (Object.prototype.hasOwnProperty.call(input, "slug")) {
      putString("slug", 120, creating, "slug");
      if (typeof output.slug === "string") {
        output.slug = (output.slug as string).normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "")
          .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
      }
    } else if (creating && typeof output.title === "string") {
      const base = output.title.normalize("NFKD").replace(/[\\u0300-\\u036f]/g, "")
        .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "article";
      output.slug = `${base}-${crypto.randomUUID().slice(0, 8)}`;
    }
    if (Object.prototype.hasOwnProperty.call(input, "source_url")) {
      const value = input.source_url;
      if (value === null) output.source_url = null;
      else {
        if (typeof value !== "string" || value.length > 2_048) throw new InvalidPayloadError("Invalid source_url.");
        let parsed: URL;
        try { parsed = new URL(value); } catch { throw new InvalidPayloadError("Invalid source_url."); }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new InvalidPayloadError("Invalid source_url.");
        output.source_url = parsed.toString();
      }
    }
    putBoolean("published");
  }

  return output;
}

async function authForGuild(guildId: string) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) throw new Response("Unauthorized", { status: 401 });
  await assertGuildAccess(session, guildId);
  return session;
}

function handleRouteError(error: unknown, route: string) {
  if (error instanceof Response) return error;
  if (error instanceof InvalidPayloadError) return jsonError(error.message, 400);
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return jsonError("Unauthorized", 401);
  if (message === "GUILD_ACCESS_DENIED" || message === "INVALID_REQUEST_ORIGIN") return jsonError("Forbidden", 403);
  console.error(route, error);
  return jsonError("Request failed");
}

export async function GET(request: Request, context: RouteContext) {
  try {
    const { resource } = await context.params;
    const config = RESOURCE_CONFIG[resource as ResourceKey];
    if (!config) return jsonError("Unknown platform resource", 404);

    const guildId = new URL(request.url).searchParams.get("guildId");
    if (!validateGuildId(guildId)) return jsonError("Invalid guildId", 400);

    await authForGuild(guildId);
    await requireGuildFeature(guildId, config.feature);

    const { data, error } = await supabaseServer
      .from(config.table)
      .select("*")
      .eq("guild_id", guildId)
      .order(config.order, { ascending: resource === "forms" });

    if (error) throw error;
    return NextResponse.json(
      { resource, items: data ?? [] },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return handleRouteError(error, "[platform/get]");
  }
}

export async function POST(request: Request, context: RouteContext) {
  try {
    if (!isSameOrigin(request)) return jsonError("Forbidden", 403);
    const { resource } = await context.params;
    const config = RESOURCE_CONFIG[resource as ResourceKey];
    if (!config) return jsonError("Unknown platform resource", 404);
    if (resource === "csat") return jsonError("CSAT entries are read-only", 405);

    const body = await request.json().catch(() => null);
    if (!isRecord(body)) return jsonError("Invalid request body", 400);
    const guildId = typeof body.guildId === "string" ? body.guildId : "";
    if (!validateGuildId(guildId)) return jsonError("Invalid guildId", 400);

    const session = await authForGuild(guildId);
    await requireGuildFeature(guildId, config.feature);

    const payload = normalizeResourcePayload(resource as Exclude<ResourceKey, "csat">, body, true);
    payload.guild_id = guildId;
    if (config.createdBy) payload.created_by = session.user?.id ?? null;
    if (config.updatedAt) payload.updated_at = new Date().toISOString();

    const { data, error } = await supabaseServer.from(config.table).insert(payload).select().single();
    if (error) throw error;

    const { error: auditError } = await supabaseServer.from("ticket_audit_logs").insert({
      guild_id: guildId,
      actor_id: session.user?.id ?? null,
      action: `platform.${resource}.created`,
      target_type: resource,
      target_id: String(data.id),
      metadata: { id: data.id },
    });
    if (auditError) console.error("[platform/audit-create]", auditError);

    return NextResponse.json({ item: data }, { status: 201 });
  } catch (error) {
    return handleRouteError(error, "[platform/post]");
  }
}

export async function PATCH(request: Request, context: RouteContext) {
  try {
    if (!isSameOrigin(request)) return jsonError("Forbidden", 403);
    const { resource } = await context.params;
    const config = RESOURCE_CONFIG[resource as ResourceKey];
    if (!config) return jsonError("Unknown platform resource", 404);
    if (resource === "csat") return jsonError("CSAT entries are read-only", 405);

    const body = await request.json().catch(() => null);
    if (!isRecord(body)) return jsonError("Invalid request body", 400);
    const guildId = typeof body.guildId === "string" ? body.guildId : "";
    const id = typeof body.id === "string" ? body.id : "";
    if (!validateGuildId(guildId) || !isUuid(id)) return jsonError("guildId and valid id are required", 400);

    const session = await authForGuild(guildId);
    await requireGuildFeature(guildId, config.feature);

    const payload = normalizeResourcePayload(resource as Exclude<ResourceKey, "csat">, body, false);
    if (Object.keys(payload).length === 0) return jsonError("No valid fields provided", 400);
    if (config.updatedAt) payload.updated_at = new Date().toISOString();

    const { data, error } = await supabaseServer
      .from(config.table)
      .update(payload)
      .eq("id", id)
      .eq("guild_id", guildId)
      .select()
      .single();
    if (error) throw error;

    const { error: auditError } = await supabaseServer.from("ticket_audit_logs").insert({
      guild_id: guildId,
      actor_id: session.user?.id ?? null,
      action: `platform.${resource}.updated`,
      target_type: resource,
      target_id: id,
      metadata: { id },
    });
    if (auditError) console.error("[platform/audit-update]", auditError);

    return NextResponse.json({ item: data });
  } catch (error) {
    return handleRouteError(error, "[platform/patch]");
  }
}

export async function DELETE(request: Request, context: RouteContext) {
  try {
    if (!isSameOrigin(request)) return jsonError("Forbidden", 403);
    const { resource } = await context.params;
    const config = RESOURCE_CONFIG[resource as ResourceKey];
    if (!config) return jsonError("Unknown platform resource", 404);
    if (resource === "csat") return jsonError("CSAT entries are read-only", 405);

    const { searchParams } = new URL(request.url);
    const guildId = searchParams.get("guildId");
    const id = searchParams.get("id");
    if (!validateGuildId(guildId) || !isUuid(id)) return jsonError("guildId and valid id are required", 400);

    const session = await authForGuild(guildId);
    await requireGuildFeature(guildId, config.feature);

    const { error } = await supabaseServer
      .from(config.table)
      .delete()
      .eq("id", id)
      .eq("guild_id", guildId);
    if (error) throw error;

    const { error: auditError } = await supabaseServer.from("ticket_audit_logs").insert({
      guild_id: guildId,
      actor_id: session.user?.id ?? null,
      action: `platform.${resource}.deleted`,
      target_type: resource,
      target_id: id,
      metadata: { id },
    });
    if (auditError) console.error("[platform/audit-delete]", auditError);

    return NextResponse.json({ success: true });
  } catch (error) {
    return handleRouteError(error, "[platform/delete]");
  }
}
