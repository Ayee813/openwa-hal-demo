"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { loadBills } from "@/lib/bills-source";
import { DEMO_BRANCH_ID, generateDemoBills } from "@/lib/demo";
import type { LatestMessage } from "@/lib/bill";
import { latestMessages, queueBills, syncStatuses, type QueueResult } from "@/lib/notify";
import { OpenWAError, branchSessionName, openwa, type SessionStatus } from "@/lib/openwa";
import { PLACEHOLDERS } from "@/lib/message";
import { parsePacing, storedPacing } from "@/lib/pacing";
import { toLaoMsisdn } from "@/lib/phone";
import { redirectIfSignedOut, requireBranch } from "@/lib/session";
import { createAdminClient } from "@/lib/supabase/admin";
import { waProblem } from "@/lib/wa-problem";
import { readWa, saveWa } from "@/lib/wa-session";

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------------------------------------------------------------------------
// Sending bills
// ---------------------------------------------------------------------------

const filter = z.object({
  startDate: z.iso.date(),
  endDate: z.iso.date(),
  status: z.enum(["arrived_status", ""]),
});

export type BillFilter = z.infer<typeof filter>;

const request = z.object({
  filter,
  /** Bill numbers to send; omitted means every bill in the filter. */
  billNumbers: z.array(z.string().min(1).max(60)).max(500).optional(),
  resend: z.boolean().default(false),
});

/**
 * Sends WhatsApp messages for the selected bills, or for every bill in the
 * date range. The bills are re-read from HAL here with the user's own token
 * (or from demo_bills for the development account),
 * so the browser can only pick which of its branch's bills to send, never
 * supply a phone number or text.
 */
export async function sendBills(input: z.input<typeof request>): Promise<QueueResult> {
  const parsed = request.safeParse(input);
  const empty = { queued: 0, alreadySent: 0, cannot: 0 };
  if (!parsed.success) return { ...empty, error: "ຂໍ້ມູນບໍ່ຖືກຕ້ອງ" };

  const { session, branch } = await requireBranch();
  const { filter: f, billNumbers, resend } = parsed.data;

  let bills;
  try {
    ({ bills } = await loadBills(session, { branchId: session.branchId, ...f }, 1000));
  } catch (e) {
    redirectIfSignedOut(e);
    return { ...empty, error: errorText(e) };
  }

  const wanted = billNumbers ? new Set(billNumbers) : null;
  const chosen = wanted ? bills.filter((b) => wanted.has(b.billNumber)) : bills;
  if (chosen.length > 500) {
    return { ...empty, error: `ມີ ${chosen.length} ບິນ, ສົ່ງໄດ້ສູງສຸດ 500 ຕໍ່ຄັ້ງ. ເລືອກຊ່ວງວັນທີໃຫ້ສັ້ນລົງ` };
  }

  return queueBills(session, branch, chosen, { resend });
}

/** Latest WhatsApp status of the given bills; polled while messages are in flight. */
export async function billStatuses(
  billNumbers: string[],
): Promise<Record<string, LatestMessage>> {
  const numbers = z.array(z.string().max(60)).max(1000).safeParse(billNumbers);
  if (!numbers.success) return {};
  const { branch } = await requireBranch();
  const db = createAdminClient();
  await syncStatuses(branch, db);
  return latestMessages(branch.id, numbers.data, db);
}

// ---------------------------------------------------------------------------
// Mock bills (development account only)
// ---------------------------------------------------------------------------

const generate = z.object({
  count: z.coerce.number().int().min(1, "ຢ່າງໜ້ອຍ 1 ບິນ").max(50, "ສູງສຸດ 50 ບິນ"),
  phones: z
    .string()
    .trim()
    .max(300)
    .transform((v) => v.split(/[|,;/\s]+/).filter(Boolean))
    .refine((nums) => nums.length > 0, "ໃສ່ເບີຜູ້ຮັບຢ່າງໜ້ອຍ 1 ເບີ")
    .refine((nums) => nums.length <= 10, "ໃສ່ໄດ້ສູງສຸດ 10 ເບີ")
    .refine((nums) => nums.every((n) => toLaoMsisdn(n) !== null), "ມີເບີໂທທີ່ບໍ່ຖືກຕ້ອງ"),
  date: z.iso.date(),
  includeBad: z.boolean(),
});

export type DemoState = { ok?: string; error?: string };

/** Makes mock parcels that "arrived" at the demo branch, sent to the given numbers. */
export async function generateBills(_prev: DemoState, formData: FormData): Promise<DemoState> {
  const { session } = await requireBranch();
  if (!session.demo || session.branchId !== DEMO_BRANCH_ID) return { error: "ສະເພາະບັນຊີທົດລອງ" };

  const parsed = generate.safeParse({
    count: formData.get("count"),
    phones: formData.get("phones") ?? "",
    date: formData.get("date"),
    includeBad: formData.get("includeBad") === "on",
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "ຂໍ້ມູນບໍ່ຖືກຕ້ອງ" };

  const rows = generateDemoBills(parsed.data);
  const { error } = await createAdminClient()
    .from("demo_bills")
    .upsert(rows, { onConflict: "branch_id,bill_number", ignoreDuplicates: true });
  if (error) return { error: error.message };

  revalidatePath("/bills");
  return { ok: `ສ້າງ ${rows.length} ບິນແລ້ວ (ວັນທີ ${parsed.data.date})` };
}

/** Deletes every mock bill and its message log. */
export async function resetDemo(): Promise<DemoState> {
  const { session } = await requireBranch();
  if (!session.demo || session.branchId !== DEMO_BRANCH_ID) return { error: "ສະເພາະບັນຊີທົດລອງ" };

  const db = createAdminClient();
  const [bills, logs] = await Promise.all([
    db.from("demo_bills").delete().eq("branch_id", session.branchId),
    db.from("message_logs").delete().eq("branch_id", session.branchId),
  ]);
  const error = bills.error ?? logs.error;
  if (error) return { error: error.message };

  revalidatePath("/bills");
  return { ok: "ລຶບຂໍ້ມູນທົດລອງແລ້ວ" };
}

// ---------------------------------------------------------------------------
// WhatsApp session of the branch
// ---------------------------------------------------------------------------

export type WaState = {
  status: SessionStatus | "not_connected";
  qr?: string;
  phone?: string | null;
  name?: string | null;
  error?: string;
};

/** The gateway's state for the page, with any problem put in words staff can act on. */
function waStateError(e: unknown): WaState {
  console.error("[whatsapp]", errorText(e));
  return { status: "failed", error: waProblem(errorText(e)) ?? undefined };
}

export async function whatsappState(): Promise<WaState> {
  const { branch } = await requireBranch();

  try {
    const s = await readWa(branch);
    if (!s) return { status: "not_connected" };
    const qr =
      s.status === "qr_ready" ? (await openwa.getQr(s.id).catch(() => null))?.qrCode : undefined;
    return {
      status: s.status,
      qr,
      phone: s.phone,
      name: s.pushName,
      error: waProblem(s.lastError, s.restriction) ?? undefined,
    };
  } catch (e) {
    return waStateError(e);
  }
}

export async function connectWhatsApp(): Promise<WaState> {
  const { branch } = await requireBranch();

  try {
    let s = await readWa(branch);

    if (!s) {
      const name = branchSessionName(branch.id);
      const existing = (await openwa.listSessions()).find((x) => x.name === name);
      const { id } = existing ?? (await openwa.createSession(name));
      await saveWa(branch.id, { wa_session_id: id, wa_status: "created" });
      s = await openwa.getSession(id);
    }

    if (["created", "disconnected", "failed", "action_required"].includes(s.status)) {
      // A broken engine may still be loaded (stuck on a WhatsApp screen, or
      // between reconnects), and OpenWA refuses to start a session that has one.
      if (s.engineLoaded || s.status === "action_required") {
        await openwa.stopSession(s.id).catch(() => undefined);
      }
      await openwa.startSession(s.id);
    }
  } catch (e) {
    return waStateError(e);
  }

  return whatsappState();
}

/**
 * Unlinks the number and lets the session accept a different one. OpenWA keeps
 * a session bound to its last number and only a logout of a *running* session
 * clears that, so a stopped one is started first.
 */
async function unlink(id: string) {
  let s = await openwa.getSession(id);
  const linked = s.status === "ready";
  if (!s.engineLoaded) {
    await openwa.startSession(id);
    for (let i = 0; i < 15 && !["ready", "qr_ready", "failed"].includes(s.status); i++) {
      await new Promise((r) => setTimeout(r, 2000));
      s = await openwa.getSession(id);
    }
  }
  try {
    await openwa.logout(id);
  } catch (e) {
    // Nothing was linked, so there was no device to remove; the binding is cleared all the same.
    const incomplete = e instanceof OpenWAError && e.code === "SESSION_LOGOUT_INCOMPLETE";
    if (!incomplete || linked || s.status === "ready") throw e;
  }
}

export async function logoutWhatsApp(): Promise<WaState> {
  const { branch } = await requireBranch();
  if (branch.wa_session_id) {
    try {
      await unlink(branch.wa_session_id);
    } catch (e) {
      // Still linked as far as we know: say so instead of showing "disconnected".
      if (!(e instanceof OpenWAError && e.status === 404)) return waStateError(e);
    }
    await saveWa(branch.id, { wa_status: "disconnected", wa_phone: null, wa_name: null });
  }
  revalidatePath("/", "layout");
  return { status: "disconnected" };
}

// ---------------------------------------------------------------------------
// Branch settings
// ---------------------------------------------------------------------------

/** "02052415523, 02054656540" → "02052415523 | 02054656540"; every number must be valid. */
const phoneList = z
  .string()
  .trim()
  .max(120)
  .transform((v) => v.split(/[|,;/\s]+/).filter(Boolean))
  .refine((nums) => nums.every((n) => toLaoMsisdn(n) !== null), "ມີເບີໂທທີ່ບໍ່ຖືກຕ້ອງ")
  .refine((nums) => nums.length <= 4, "ໃສ່ໄດ້ສູງສຸດ 4 ເບີ")
  .transform((nums) => nums.join(" | "));

const settings = z.object({
  staff_phone: phoneList,
  pickup_days: z.coerce.number().int().min(1).max(60),
});

export type SettingsState = { ok?: string; error?: string };

export async function updateBranchSettings(
  _prev: SettingsState,
  formData: FormData,
): Promise<SettingsState> {
  const { branch } = await requireBranch();
  const parsed = settings.safeParse({
    staff_phone: formData.get("staff_phone") ?? "",
    pickup_days: formData.get("pickup_days"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "ຂໍ້ມູນບໍ່ຖືກຕ້ອງ" };

  const { error } = await createAdminClient()
    .from("branches")
    .update({ ...parsed.data, staff_phone: parsed.data.staff_phone || null })
    .eq("id", branch.id);
  if (error) return { error: error.message };

  revalidatePath("/", "layout");
  return { ok: "ບັນທຶກແລ້ວ" };
}

// ---------------------------------------------------------------------------
// Sending pace
// ---------------------------------------------------------------------------

const PACING_FIELDS = ["delayMin", "delayMax", "batchSize", "restMin", "restMax", "hourlyLimit", "dailyLimit"] as const;

/**
 * Saves the signed-in branch's own sending pace. The branch comes from the
 * session, never the form, and every number is checked against the fixed
 * bounds in lib/pacing.ts, so no setting can switch the protection off.
 * It applies from the next batch; one already sending keeps its pace.
 */
export async function updatePacing(_prev: SettingsState, formData: FormData): Promise<SettingsState> {
  const { branch } = await requireBranch();
  const parsed = parsePacing({
    ...Object.fromEntries(PACING_FIELDS.map((k) => [k, formData.get(k)])),
    rampUp: formData.get("rampUp") === "on",
  });
  if (!parsed.ok) return { error: parsed.error };

  const { error } = await createAdminClient()
    .from("branches")
    .update({ pacing: storedPacing(parsed.value), daily_limit: parsed.value.dailyLimit })
    .eq("id", branch.id);
  if (error) return { error: error.message };

  revalidatePath("/", "layout");
  return { ok: "ບັນທຶກແລ້ວ, ໃຊ້ກັບການສົ່ງຄັ້ງຕໍ່ໄປ" };
}

// ---------------------------------------------------------------------------
// The branch's own arrival message
// ---------------------------------------------------------------------------

const templateBody = z
  .string()
  .trim()
  .min(1, "ຂໍ້ຄວາມຫວ່າງບໍ່ໄດ້")
  .max(2000, "ຂໍ້ຄວາມຍາວເກີນ 2000 ຕົວອັກສອນ")
  .refine((v) => v.includes("{shipment_number}"), "ຕ້ອງມີ {shipment_number} ເພື່ອໃຫ້ລູກຄ້າຮູ້ເລກບິນ")
  .superRefine((v, ctx) => {
    const unknown = [...v.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).filter((k) => !(k in PLACEHOLDERS));
    if (unknown.length) ctx.addIssue({ code: "custom", message: `ບໍ່ຮູ້ຈັກ {${unknown[0]}}` });
  });

/** Saves the branch's wording; `reset` goes back to the shared template. */
export async function updateTemplate(_prev: SettingsState, formData: FormData): Promise<SettingsState> {
  const { branch } = await requireBranch();
  const reset = formData.get("reset") === "1";
  const parsed = reset ? null : templateBody.safeParse(formData.get("body") ?? "");
  if (parsed && !parsed.success) return { error: parsed.error.issues[0]?.message ?? "ຂໍ້ມູນບໍ່ຖືກຕ້ອງ" };

  const { error } = await createAdminClient()
    .from("branches")
    .update({ arrival_template: parsed?.data ?? null })
    .eq("id", branch.id);
  if (error) return { error: error.message };

  revalidatePath("/", "layout");
  return { ok: reset ? "ກັບໄປໃຊ້ຂໍ້ຄວາມມາດຕະຖານແລ້ວ" : "ບັນທຶກຂໍ້ຄວາມແລ້ວ" };
}
