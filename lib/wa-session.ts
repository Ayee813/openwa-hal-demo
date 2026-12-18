import "server-only";

import { cache } from "react";
import { OpenWAError, openwa, type SessionStatus, type WaSession } from "@/lib/openwa";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch } from "@/lib/types";

/**
 * The branch's WhatsApp session as the gateway sees it now. `branches.wa_*` is
 * only a copy: a number WhatsApp unlinks overnight would otherwise keep showing
 * as connected until someone opened the WhatsApp page.
 */

export type WaStatus = SessionStatus | "not_connected";

type WaPatch = {
  wa_session_id?: string | null;
  wa_status: WaStatus;
  wa_phone?: string | null;
  wa_name?: string | null;
};

export async function saveWa(branchId: number, patch: WaPatch) {
  await createAdminClient()
    .from("branches")
    .update({ ...patch, wa_updated_at: new Date().toISOString() })
    .eq("id", branchId);
}

/** Reads the session and brings the saved copy in step; null when the gateway no longer has it. */
export async function readWa(branch: Branch, signal?: AbortSignal): Promise<WaSession | null> {
  if (!branch.wa_session_id) return null;
  try {
    const s = await openwa.getSession(branch.wa_session_id, signal);
    if (
      s.status !== branch.wa_status ||
      (s.phone ?? null) !== branch.wa_phone ||
      (s.pushName ?? null) !== branch.wa_name
    ) {
      await saveWa(branch.id, { wa_status: s.status, wa_phone: s.phone, wa_name: s.pushName });
    }
    return s;
  } catch (e) {
    if (!(e instanceof OpenWAError && e.status === 404)) throw e;
    await saveWa(branch.id, { wa_session_id: null, wa_status: "not_connected", wa_phone: null, wa_name: null });
    return null;
  }
}

/** One gateway call per request, however many components ask. */
const statusOnce = cache((branchId: number) => ({ branchId, value: null as Promise<WaStatus> | null }));

/** Live status for badges and the send button; "failed" when the gateway doesn't answer quickly. */
export function liveWaStatus(branch: Branch): Promise<WaStatus> {
  const slot = statusOnce(branch.id);
  return (slot.value ??= readWa(branch, AbortSignal.timeout(4000))
    .then((s): WaStatus => s?.status ?? "not_connected")
    .catch((): WaStatus => "failed"));
}
