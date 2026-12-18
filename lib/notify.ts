import "server-only";

import { after } from "next/server";
import { SENT, billMessage, type Bill, type LatestMessage } from "@/lib/bill";
import { laosDatePlus } from "@/lib/message";
import { OpenWAError, openwa } from "@/lib/openwa";
import {
  COOL_DOWN_MS,
  batchRest,
  dailyCap,
  daysActive,
  hourlyWait,
  messageDelay,
  resolvePacing,
  type PacingConfig,
} from "@/lib/pacing";
import { phoneProblem, toChatId, toLaoMsisdn } from "@/lib/phone";
import type { Session } from "@/lib/session";
import { arrivalTemplate } from "@/lib/template";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Branch, MessageStatus } from "@/lib/types";

/**
 * Sending WhatsApp bill notifications for a branch.
 *
 * `queueBills` writes one `message_logs` row per bill (status `queued`) and
 * returns at once; the sending runs after the response, paced by lib/pacing.ts
 * (the branch's own gaps, rests and hourly limit), so the branch number is not flagged for spam.
 * The queue itself is in memory: `resumeQueued` picks the rows up again after a restart.
 *
 * Bills always come from the HAL API on the server (never from the browser),
 * and every query is scoped to the session's branch id. The secret-key client
 * is used because users sign in with HAL, not Supabase.
 */

type Db = ReturnType<typeof createAdminClient>;

export type QueueResult = {
  queued: number;
  alreadySent: number;
  /** Skipped: bad or 030 number, or a number already found without WhatsApp. */
  cannot: number;
  error?: string;
  /** The branch's WhatsApp isn't connected: send staff to the WhatsApp page. */
  needsWhatsApp?: boolean;
};

function laosMidnight(): string {
  return `${laosDatePlus(0)}T00:00:00+07:00`;
}

/** The branch's WhatsApp session, only if it is connected right now. */
export async function readySession(branch: Branch): Promise<string> {
  if (!branch.wa_session_id) {
    throw new OpenWAError("ສາຂານີ້ຍັງບໍ່ໄດ້ເຊື່ອມ WhatsApp", 409);
  }
  const s = await openwa.getSession(branch.wa_session_id);
  if (s.status !== "ready") {
    throw new OpenWAError(
      `WhatsApp ຂອງສາຂາບໍ່ພ້ອມ (ສະຖານະ: ${s.status}). ເຂົ້າໜ້າ WhatsApp ເພື່ອເຊື່ອມຄືນ`,
      409,
    );
  }
  return s.id;
}

/** Latest message per bill number for this branch. */
export async function latestMessages(
  branchId: number,
  billNumbers: string[],
  db: Db = createAdminClient(),
): Promise<Record<string, LatestMessage>> {
  // In chunks, so the `in (...)` filter stays within URL length limits.
  const chunks: string[][] = [];
  for (let i = 0; i < billNumbers.length; i += 200) chunks.push(billNumbers.slice(i, i + 200));
  const results = await Promise.all(
    chunks.map((chunk) =>
      db
        .from("message_logs")
        .select("bill_number, status, error, created_at")
        .eq("branch_id", branchId)
        .in("bill_number", chunk)
        .order("created_at", { ascending: false }),
    ),
  );

  const out: Record<string, LatestMessage> = {};
  for (const row of results.flatMap((r) => r.data ?? [])) {
    if (row.bill_number && !out[row.bill_number]) {
      out[row.bill_number] = { status: row.status, error: row.error, at: row.created_at };
    }
  }
  return out;
}

/** Messages the branch queued today, and how many days its number has been in use (0 = the first day). */
export async function usageToday(branchId: number, db: Db = createAdminClient()) {
  const [{ count }, { data: first }] = await Promise.all([
    db
      .from("message_logs")
      .select("id", { count: "exact", head: true })
      .eq("branch_id", branchId)
      .gte("created_at", laosMidnight()),
    // The branch's first message ever: a number new to the app ramps up slowly.
    db
      .from("message_logs")
      .select("created_at")
      .eq("branch_id", branchId)
      .order("created_at", { ascending: true })
      .limit(1),
  ]);
  const firstAt = first?.[0] ? Date.parse(first[0].created_at) : null;
  return { sentToday: count ?? 0, days: daysActive(firstAt, Date.parse(laosMidnight())) };
}

export async function queueBills(
  session: Session,
  branch: Branch,
  bills: Bill[],
  { resend = false }: { resend?: boolean } = {},
): Promise<QueueResult> {
  const result: QueueResult = { queued: 0, alreadySent: 0, cannot: 0 };
  if (bills.length === 0) return { ...result, error: "ບໍ່ມີບິນທີ່ຈະສົ່ງ" };

  let sessionId: string;
  try {
    sessionId = await readySession(branch);
  } catch (e) {
    const notReady = e instanceof OpenWAError && e.status === 409;
    return { ...result, error: (e as Error).message, ...(notReady ? { needsWhatsApp: true } : {}) };
  }

  const db = createAdminClient();
  const [template, { sentToday, days }, latest] = await Promise.all([
    arrivalTemplate(branch, db),
    usageToday(branch.id, db),
    latestMessages(
      branch.id,
      bills.map((b) => b.billNumber),
    ),
  ]);
  if (!template.body) return { ...result, error: "ບໍ່ພົບແມ່ແບບຂໍ້ຄວາມ" };

  // One message per bill number. Numbers that can't get WhatsApp are never
  // sent; ones already sent, or already found without WhatsApp, only on resend.
  const seen = new Set<string>();
  const todo = bills.filter((b) => {
    if (seen.has(b.billNumber)) return false;
    seen.add(b.billNumber);
    const prev = latest[b.billNumber];
    if (phoneProblem(b.receiverPhone) || (!resend && prev?.status === "no_whatsapp")) {
      result.cannot++;
      return false;
    }
    if (!resend && prev && SENT.includes(prev.status)) {
      result.alreadySent++;
      return false;
    }
    return true;
  });

  if (todo.length === 0) {
    return {
      ...result,
      error: result.cannot && !result.alreadySent
        ? "ບິນທີ່ເລືອກສົ່ງບໍ່ໄດ້ (ເບີໂທບໍ່ຖືກຕ້ອງ ຫຼື ບໍ່ມີ WhatsApp)"
        : "ບິນທີ່ເລືອກສົ່ງແລ້ວ ຫຼື ສົ່ງບໍ່ໄດ້ທັງໝົດ",
    };
  }

  const pacing = resolvePacing(branch.pacing, branch.daily_limit);
  const cap = dailyCap(pacing, days);
  const left = cap - sentToday;
  if (todo.length > left) {
    const ramping = cap < pacing.dailyLimit;
    return {
      ...result,
      error: ramping
        ? `ເບີ WhatsApp ໃໝ່ ຕ້ອງເພີ່ມຈຳນວນຄ່ອຍໆ ເພື່ອບໍ່ໃຫ້ຖືກບລັອກ: ມື້ນີ້ສົ່ງໄດ້ສູງສຸດ ${cap} ຂໍ້ຄວາມ, ເຫຼືອ ${Math.max(left, 0)}`
        : `ເກີນເພດານສົ່ງຕໍ່ວັນ (${cap}). ມື້ນີ້ເຫຼືອ ${Math.max(left, 0)} ຂໍ້ຄວາມ`,
    };
  }

  const rows = todo.map((b) => {
    const msisdn = toLaoMsisdn(b.receiverPhone)!;
    const body = billMessage(template.body, b, {
      name: branch.name,
      district: branch.district,
      province: branch.province,
      tel: branch.tel,
      staff_phone: branch.staff_phone,
      pickup_days: branch.pickup_days,
    });
    return {
      branch_id: branch.id,
      bill_number: b.billNumber,
      tracking_id: b.trackingId,
      receiver_name: b.receiverName,
      kind: "arrival" as const,
      phone: msisdn,
      chat_id: toChatId(msisdn),
      body,
      status: "queued" as MessageStatus,
      error: null,
      hal_user_id: session.userId,
      sent_by_name: session.name,
    };
  });

  const { data: inserted, error } = await db
    .from("message_logs")
    .insert(rows)
    .select("id, chat_id, body, status");
  if (error) return { ...result, error: error.message };

  const jobs = inserted.filter((l) => l.status === "queued" && l.chat_id);
  result.queued = jobs.length;
  after(() => deliver(db, sessionId, jobs, branch, pacing));
  return result;
}

type Job = { id: number; chat_id: string | null; body: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** This many failures in a row stop the batch (after one long rest unless the gateway is down). */
const MAX_FAILS_IN_A_ROW = 3;

/** A 5xx from OpenWA: the gateway or its browser is broken, not the number. */
function gatewayDown(e: unknown): boolean {
  return e instanceof OpenWAError && e.status >= 500;
}

/**
 * Whether the session can really reach WhatsApp. After its Chrome crashes,
 * OpenWA can report the session "ready" while WhatsApp Web inside never
 * reconnected, and every call fails with a 500 ("sendIq called before
 * startComms"). Looking up the branch's own number shows that cheaply.
 */
async function sessionWorks(sessionId: string, ownPhone: string | null): Promise<boolean> {
  if (!ownPhone) return true;
  try {
    await openwa.checkNumber(sessionId, ownPhone.replace(/\D/g, ""));
    return true;
  } catch (e) {
    if (gatewayDown(e)) return false;
    throw e;
  }
}

/** Waits up to ~90 s for the session to be ready; false as soon as it needs a person (a QR, say). */
async function waitReady(sessionId: string): Promise<boolean> {
  for (let i = 0; i < 30; i++) {
    const s = await openwa.getSession(sessionId).catch(() => null);
    if (s?.status === "ready") {
      if (i > 0) await sleep(3000); // WhatsApp Web finishes connecting just after "ready"
      return true;
    }
    if (s && ["qr_ready", "failed", "action_required"].includes(s.status)) return false;
    await sleep(3000);
  }
  return false;
}

/**
 * Stops and starts the session, which relaunches its browser with the saved
 * login (no new QR), and waits for it to be ready again.
 */
export async function restartSession(sessionId: string): Promise<boolean> {
  await openwa.stopSession(sessionId).catch(() => undefined);
  await openwa.startSession(sessionId).catch(() => undefined);
  return waitReady(sessionId);
}

/**
 * Where each WhatsApp number is in its pacing; lives as long as the server
 * process. On globalThis because Next bundles instrumentation.ts (resumeQueued)
 * apart from the server actions, and both must share one queue per number.
 */
type Pace = { sentAt: number[]; inBatch: number; lastAt: number; queue: Promise<void>; loaded: boolean };
const store = globalThis as typeof globalThis & { halPaces?: Map<string, Pace> };
const paces = (store.halPaces ??= new Map());

function paceFor(sessionId: string): Pace {
  let p = paces.get(sessionId);
  if (!p) {
    p = { sentAt: [], inBatch: 0, lastAt: 0, queue: Promise.resolve(), loaded: false };
    paces.set(sessionId, p);
  }
  return p;
}

/** After a restart, counts what the branch sent in the last hour, so the hourly limit still holds. */
async function loadPace(db: Db, branchId: number, pace: Pace) {
  if (pace.loaded) return;
  pace.loaded = true;
  const { data } = await db
    .from("message_logs")
    .select("updated_at")
    .eq("branch_id", branchId)
    .in("status", ["sent", "delivered", "read"])
    .gte("updated_at", new Date(Date.now() - 3_600_000).toISOString());
  pace.sentAt.push(...(data ?? []).map((r) => Date.parse(r.updated_at)));
}

type Sender = Pick<Branch, "id" | "wa_phone">;

/**
 * Queues a batch behind any batch already sending from the same number, so two
 * clicks never send in parallel: the gaps and the hourly limit hold across batches.
 */
function deliver(db: Db, sessionId: string, jobs: Job[], sender: Sender, cfg: PacingConfig): Promise<void> {
  const pace = paceFor(sessionId);
  const run = pace.queue.then(async () => {
    await loadPace(db, sender.id, pace);
    await deliverNow(db, sessionId, jobs, sender.wa_phone, pace, cfg);
  });
  pace.queue = run.catch((e: unknown) => console.error("[notify] batch stopped", e));
  return pace.queue;
}

/** Waits before the next message: the usual gap, a rest after a full batch, and the hourly limit. */
async function pause(pace: Pace, cfg: PacingConfig) {
  const now = Date.now();
  let wait = 0;
  if (pace.lastAt) wait = Math.max(0, pace.lastAt + messageDelay(cfg) - now);
  if (pace.inBatch >= cfg.batchSize) {
    wait = Math.max(wait, batchRest(cfg));
    pace.inBatch = 0;
  }
  wait = Math.max(wait, hourlyWait(pace.sentAt, now + wait, cfg.hourlyLimit));
  if (wait > 0) await sleep(wait);
}

/** The send may have reached WhatsApp although it failed, so it must not simply be sent again. */
class MaybeSentError extends Error {}

const MAYBE_SENT = "ບໍ່ແນ່ໃຈວ່າສົ່ງອອກແລ້ວ ຫຼື ບໍ່. ກວດໃນ WhatsApp ຂອງສາຂາກ່ອນສົ່ງຄືນ";

async function deliverNow(
  db: Db,
  sessionId: string,
  jobs: Job[],
  ownPhone: string | null,
  pace: Pace,
  cfg: PacingConfig,
) {
  let restarted = false;
  let failsInARow = 0;
  let cooledDown = false;
  const retried = new Set<number>();

  // Repair a session that only looks ready before sending anything.
  if (!(await sessionWorks(sessionId, ownPhone).catch(() => true))) {
    restarted = true;
    if (!(await restartSession(sessionId))) return giveBack(db, jobs, 0);
  }

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    await pause(pace, cfg);

    let status: MessageStatus;
    let patch: { chat_id?: string; wa_message_id?: string; error?: string | null } = {};

    try {
      ({ status, patch } = await sendOne(sessionId, job));
      failsInARow = 0;
    } catch (e) {
      const maybeSent = e instanceof MaybeSentError;
      const cause = maybeSent ? e.cause : e;

      // OpenWA's own daily cap: nothing more goes out today.
      if (cause instanceof OpenWAError && cause.status === 429) return giveBack(db, jobs, i);

      // Is the number still linked? WhatsApp can unlink it in the middle of a
      // batch; going on would only turn every remaining bill into a failure.
      let usable: boolean;
      if (gatewayDown(cause) && !restarted) {
        restarted = true;
        usable = await restartSession(sessionId);
      } else {
        usable = await waitReady(sessionId);
      }
      if (!usable) {
        if (maybeSent) await setStatus(db, job.id, "failed", { error: MAYBE_SENT });
        return giveBack(db, jobs, maybeSent ? i + 1 : i);
      }

      // Once more with the same key, which OpenWA never sends twice.
      if (!retried.has(job.id)) {
        retried.add(job.id);
        i--;
        continue;
      }

      status = "failed";
      patch = { error: maybeSent ? MAYBE_SENT : e instanceof Error ? e.message.slice(0, 500) : String(e) };
      if (++failsInARow >= MAX_FAILS_IN_A_ROW) {
        await setStatus(db, job.id, status, patch);
        // A broken gateway won't mend by waiting. Anything else (WhatsApp
        // refusing us) gets one long rest, then the rest of the batch is given back.
        if (gatewayDown(cause) || cooledDown) return giveBack(db, jobs, i + 1);
        cooledDown = true;
        failsInARow = 0;
        await sleep(COOL_DOWN_MS);
        continue;
      }
    }

    // Only a message that really went to WhatsApp counts toward the pacing.
    if (status === "sent") {
      pace.sentAt.push(Date.now());
      pace.inBatch++;
    }
    pace.lastAt = Date.now();
    await setStatus(db, job.id, status, patch);
  }
}

async function sendOne(
  sessionId: string,
  job: Job,
): Promise<{ status: MessageStatus; patch: { chat_id?: string; wa_message_id?: string; error?: string | null } }> {
  const msisdn = job.chat_id!.replace(/@.*/, "");
  const check = await openwa.checkNumber(sessionId, msisdn);
  if (!check.exists) return { status: "no_whatsapp", patch: { error: "ເບີນີ້ບໍ່ມີ WhatsApp" } };
  const chatId = check.whatsappId ?? job.chat_id!;
  try {
    const sent = await openwa.sendText(sessionId, chatId, job.body, `hal-bill-${job.id}`);
    return { status: "sent", patch: { chat_id: chatId, wa_message_id: sent.messageId, error: null } };
  } catch (e) {
    const unknown = e instanceof OpenWAError && e.code?.startsWith("IDEMPOTENCY_");
    if (unknown || gatewayDown(e)) throw new MaybeSentError((e as Error).message, { cause: e });
    throw e;
  }
}

/** Queued rows older than this are given back instead: the bills may have been picked up by now. */
const RESUME_MAX_AGE_MS = 12 * 3_600_000;

/**
 * Run once when the server starts: sends what the previous process had queued
 * but not sent (a deploy or crash in the middle of a batch). Without it those
 * bills would show "sending" for ever. A bill that did go out just before the
 * stop is not sent twice: its key is the same.
 */
export async function resumeQueued() {
  const startedAt = Date.now();
  const db = createAdminClient();
  const { data: rows, error } = await db
    .from("message_logs")
    .select("id, branch_id, chat_id, body, created_at")
    .eq("status", "queued")
    .lt("created_at", new Date(startedAt).toISOString())
    .order("id", { ascending: true })
    .limit(1000);
  if (error) throw new Error(error.message);
  if (!rows.length) return;

  const tooOld = rows.filter((r) => !r.chat_id || startedAt - Date.parse(r.created_at) > RESUME_MAX_AGE_MS);
  await giveBack(db, tooOld, 0);

  const byBranch = new Map<number, typeof rows>();
  for (const r of rows) {
    if (tooOld.includes(r)) continue;
    byBranch.set(r.branch_id, [...(byBranch.get(r.branch_id) ?? []), r]);
  }
  await Promise.all(
    [...byBranch].map(async ([branchId, jobs]) => {
      const { data: branch } = await db.from("branches").select("*").eq("id", branchId).maybeSingle();
      // The gateway may be starting too, after a reboot.
      if (!branch?.wa_session_id || !(await waitReady(branch.wa_session_id))) return giveBack(db, jobs, 0);
      console.log(`[notify] resuming ${jobs.length} queued messages of branch ${branchId}`);
      await deliver(db, branch.wa_session_id, jobs, branch, resolvePacing(branch.pacing, branch.daily_limit));
    }),
  );
}

function setStatus(
  db: Db,
  id: number,
  status: MessageStatus,
  patch: { chat_id?: string; wa_message_id?: string; error?: string | null },
) {
  return db
    .from("message_logs")
    .update({ status, ...patch, updated_at: new Date().toISOString() })
    .eq("id", id);
}

/**
 * The gateway can't send: drop the queued rows from `from` on, so those bills
 * go back to "not sent" instead of piling up as failures.
 */
async function giveBack(db: Db, jobs: Pick<Job, "id">[], from: number) {
  const ids = jobs.slice(from).map((j) => j.id);
  if (ids.length) await db.from("message_logs").delete().in("id", ids).eq("status", "queued");
}

/**
 * Pulls delivery / read receipts for recent messages from the gateway. OpenWA's
 * webhooks cannot reach localhost (its SSRF guard blocks private addresses), so
 * the bills page polls this instead.
 */
export async function syncStatuses(branch: Branch, db: Db = createAdminClient()) {
  if (!branch.wa_session_id) return 0;

  const since = new Date(Date.now() - 3 * 86400_000).toISOString();
  const { data: logs } = await db
    .from("message_logs")
    .select("id, chat_id, wa_message_id, status")
    .eq("branch_id", branch.id)
    .in("status", ["sent", "delivered"])
    .not("wa_message_id", "is", null)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(25);

  const sessionId = branch.wa_session_id;
  let changed = 0;
  // A few at a time: quicker than one by one, without crowding the gateway's browser.
  const rows = logs ?? [];
  for (let i = 0; i < rows.length; i += 5) {
    await Promise.all(
      rows.slice(i, i + 5).map(async (log) => {
        const remote = await openwa
          .messageStatus(sessionId, log.chat_id!, log.wa_message_id!)
          .catch(() => null);

        const next: MessageStatus | null =
          remote === "read" || remote === "delivered" || remote === "failed" ? remote : null;
        if (!next || next === log.status) return;

        changed++;
        await db
          .from("message_logs")
          .update({ status: next, updated_at: new Date().toISOString() })
          .eq("id", log.id);
      }),
    );
  }
  return changed;
}
