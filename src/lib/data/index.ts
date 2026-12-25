import "server-only";
import { cache } from "react";
import { env } from "../env";
import { MemoryStore, resetMemoryDatabase } from "./memory";
import { SupabaseStore } from "./supabase";
import { createSupabaseServiceClient } from "../supabase/server";
import type { DataStore } from "./types";

export type { DataStore, TaskFilters } from "./types";
export { DEMO_ORG_ID, DEMO_USERS, seedMemory } from "./types";

const memory = new MemoryStore();

/**
 * Returns the active repository for this request.
 *
 * `cache()` matters even though the object is trivial: a Supabase store builds
 * a client on every call, and every page asked for it several times (session,
 * layout, three queries). One instance per request means the auth cookie is
 * read once instead of four times.
 */
export const getStore = cache((): DataStore => (env.demoMode ? memory : new SupabaseStore()));

/**
 * Privileged store used only by server-side jobs. It is intentionally separate
 * from getStore(): a signed-in member must never gain cross-org access merely
 * because the notification email channel exists.
 */
export const getServiceStore = cache((): DataStore => {
  if (env.demoMode) return memory;
  return new SupabaseStore(createSupabaseServiceClient());
});

export const memoryStore = memory;
export { resetMemoryDatabase };
