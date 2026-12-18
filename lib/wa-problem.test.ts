import assert from "node:assert/strict";
import { test } from "node:test";
import { GENERIC_PROBLEM, waProblem } from "./wa-problem.ts";

test("no error means no message", () => {
  assert.equal(waProblem(null), null);
  assert.equal(waProblem(undefined, null), null);
});

test("a raw JavaScript error never reaches staff", () => {
  assert.equal(waProblem("Cannot read properties of null (reading 'Socket')"), GENERIC_PROBLEM);
});

test("a different number explains how to change numbers, without showing either number", () => {
  const text = waProblem(
    "Link rejected: this session is bound to 8562011111111, but a different WhatsApp number (8562022222222) scanned its QR.",
  )!;
  assert.match(text, /ຕັດການເຊື່ອມ/);
  assert.doesNotMatch(text, /\d{6,}/);
});

test("a restriction by WhatsApp wins over the gateway's own error", () => {
  assert.match(waProblem("timed out", { kind: "tos_block", code: "TOS_BLOCK" })!, /ຈຳກັດເບີ/);
  assert.notEqual(waProblem(null, { kind: "something_new" }), null);
});
