-- Fix the remaining mutable search paths on trigger functions.
-- These functions only touch NEW.updated_at and need only pg_catalog.
alter function public.touch_ticket_updated_at() set search_path = pg_catalog;
alter function public.touch_server_billing_updated_at() set search_path = pg_catalog;

-- Trigger invocation does not require client roles to call these functions directly.
revoke all on function public.touch_ticket_updated_at() from public, anon, authenticated;
revoke all on function public.touch_server_billing_updated_at() from public, anon, authenticated;
