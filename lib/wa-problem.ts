/**
 * What a WhatsApp problem means for staff, in Lao. OpenWA reports raw English
 * or JavaScript errors ("Cannot read properties of null"), which say nothing
 * about what to do next. Pure, so it is tested without a gateway.
 */

/** A limit WhatsApp itself put on the account, as OpenWA reports it. */
export type WaRestriction = { kind: string; code?: string | null; expiresAt?: string | null };

const RESTRICTIONS: Record<string, string> = {
  tos_block:
    "WhatsApp ຈຳກັດເບີນີ້ ຈຶ່ງເຊື່ອມບໍ່ໄດ້. ເປີດ WhatsApp ໃນໂທລະສັບຂອງສາຂາ ເພື່ອເບິ່ງສາເຫດ ແລະ ຂໍກວດຄືນ",
  reachout_timelock:
    "WhatsApp ຫ້າມເບີນີ້ສົ່ງຫາລູກຄ້າໃໝ່ຊົ່ວຄາວ. ຢຸດສົ່ງກ່ອນ ແລ້ວລໍຖ້າໃຫ້ພົ້ນກຳນົດ",
  proxy_block: "WhatsApp ບໍ່ຮັບການເຊື່ອມຕໍ່ຈາກເຊີບເວີນີ້. ແຈ້ງຜູ້ດູແລລະບົບ",
  passkey_required: "WhatsApp ຂໍ passkey ສຳລັບເບີນີ້ ຈຶ່ງເຊື່ອມຜ່ານລະບົບນີ້ບໍ່ໄດ້. ແຈ້ງຜູ້ດູແລລະບົບ",
};

export const GENERIC_PROBLEM =
  "ເປີດ WhatsApp ບໍ່ສຳເລັດ. ກົດ ເຊື່ອມ WhatsApp ອີກຄັ້ງ, ຖ້າຍັງບໍ່ໄດ້ ໃຫ້ແຈ້ງຜູ້ດູແລລະບົບ";

export function waProblem(
  raw: string | null | undefined,
  restriction?: WaRestriction | null,
): string | null {
  if (restriction) return RESTRICTIONS[restriction.kind] ?? RESTRICTIONS.tos_block!;
  if (!raw) return null;
  if (/link rejected|different whatsapp number/i.test(raw)) {
    return "ເບີທີ່ສະແກນບໍ່ແມ່ນເບີເກົ່າຂອງສາຂາ. ສະແກນດ້ວຍເບີເກົ່າ, ຫຼື ຖ້າຕ້ອງການປ່ຽນເບີ ໃຫ້ກົດ ຕັດການເຊື່ອມ ກ່ອນ ແລ້ວເຊື່ອມໃໝ່";
  }
  if (/maximum concurrent sessions/i.test(raw)) {
    return "ມີສາຂາອື່ນເຊື່ອມ WhatsApp ຢູ່ເຕັມຈຳນວນແລ້ວ. ແຈ້ງຜູ້ດູແລລະບົບ";
  }
  if (/what's new|onboarding/i.test(raw)) {
    return "WhatsApp ມີໜ້າຕ້ອນຮັບທີ່ຕ້ອງກົດຍອມຮັບກ່ອນ. ເປີດ web.whatsapp.com ດ້ວຍເບີຂອງສາຂາ ກົດຜ່ານໜ້ານັ້ນ ແລ້ວກົດ ເຊື່ອມ WhatsApp ອີກຄັ້ງ";
  }
  return GENERIC_PROBLEM;
}
