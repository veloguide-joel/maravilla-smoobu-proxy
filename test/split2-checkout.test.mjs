// SPLIT2: "Book both homes" — link parsing, the second-payment step and the two-bookings wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSplitQuery, splitProblemText, SPLIT_TWO_TEXT } from "../public/split.js";
import { readSplit, writeSplit, splitStep, SPLIT_KEY } from "../public/checkout.js";

const memory = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const T1 = "a".repeat(43), T2 = "b".repeat(43);

test("the split link gives two back-to-back stays and refuses anything else", () => {
  const r = parseSplitQuery("?a=628385&b=628398&from=2027-01-10&mid=2027-01-13&to=2027-01-17&guests=2");
  assert.equal(r.ok, true);
  assert.deepEqual(r.parts.map((p) => [p.listingId, p.from, p.to, p.nights]), [[628385, "2027-01-10", "2027-01-13", 3], [628398, "2027-01-13", "2027-01-17", 4]]);
  for (const bad of ["?a=1&b=1&from=2027-01-10&mid=2027-01-13&to=2027-01-17&guests=2", "?a=1&b=2&from=2027-01-13&mid=2027-01-13&to=2027-01-17&guests=2",
    "?a=1&b=2&from=2027-01-10&mid=2027-01-18&to=2027-01-17&guests=2", "?a=1&b=2&from=2027-01-10&mid=2027-01-13&to=2027-01-17&guests=0",
    "?a=1&b=2&from=2027-01-10&mid=2027-01-13&to=2027-01-17&guests=2&x=1", "?a=1&b=2&from=2027-02-30&mid=2027-03-03&to=2027-03-05&guests=2", ""])
    assert.equal(parseSplitQuery(bad).ok, false, bad);
});

test("the guest is told before agreeing that the first booking stands if the second is not completed", () => {
  assert.match(SPLIT_TWO_TEXT, /two separate bookings/);
  assert.match(SPLIT_TWO_TEXT, /If you don't complete the second booking, your first booking still stands under its own terms\./);
  const html = readFileSync(new URL("../public/split.html", import.meta.url), "utf8");
  assert.match(html, /id="sp-two"/); assert.match(html, /id="sp-terms"/);
  const co = readFileSync(new URL("../public/checkout.html", import.meta.url), "utf8");
  assert.match(co, /If you don't complete the second booking, your first booking still stands under its own terms\./);
  assert.match(splitProblemText("NOT_AVAILABLE"), /no longer free/); assert.match(splitProblemText("weird"), /Nothing was charged/);
});

test("home 2 is offered only in the tab that paid home 1, and 'both booked' only after home 2", () => {
  const s = memory();
  assert.equal(readSplit(s), null);
  assert.equal(writeSplit(s, { a: T1, b: T2, stage: "a", bName: "Studio Conejo", bLink: "checkout.html?listing=2", at: 1 }), true);
  const sp = readSplit(s);
  assert.equal(sp.bName, "Studio Conejo");
  for (const scr of ["authorized", "confirming", "finalizing", "complete"]) assert.equal(splitStep(sp, T1, scr), "next");
  for (const scr of ["details", "pay", "payWait", "terminal", "review"]) assert.equal(splitStep(sp, T1, scr), null);
  assert.equal(splitStep(sp, T2, "complete"), null);                       // another booking in this tab
  writeSplit(s, { ...sp, stage: "b" });
  assert.equal(splitStep(readSplit(s), T2, "complete"), "done");
  assert.equal(splitStep(readSplit(s), T2, "confirming"), null);
  s.setItem(SPLIT_KEY, JSON.stringify({ a: "x", b: T2, stage: "a" })); assert.equal(readSplit(s), null);   // malformed: ignored
  s.setItem(SPLIT_KEY, JSON.stringify({ a: T1, b: T2, stage: "a", bLink: "https://evil.example/" })); assert.equal(readSplit(s).bLink, "https://www.micasadirect.com/");
});

// COMBO1: "stay together" — two or three homes on the same dates, the group shared between them.
test("a stay-together link gives two or three homes on the same dates, each with its own guests", async () => {
  const { togetherText } = await import("../public/split.js");
  const r = parseSplitQuery("?homes=628346,628372,628377&from=2027-05-03&to=2027-05-10&g=4,4,4");
  assert.equal(r.ok, true); assert.equal(r.mode, "together"); assert.equal(r.guests, 12);
  assert.deepEqual(r.parts.map((p) => [p.listingId, p.from, p.to, p.nights, p.guests]), [[628346, "2027-05-03", "2027-05-10", 7, 4], [628372, "2027-05-03", "2027-05-10", 7, 4], [628377, "2027-05-03", "2027-05-10", 7, 4]]);
  for (const bad of ["?homes=1&from=2027-05-03&to=2027-05-10&g=4", "?homes=1,2,3,4&from=2027-05-03&to=2027-05-10&g=1,1,1,1", "?homes=1,1&from=2027-05-03&to=2027-05-10&g=2,2",
    "?homes=1,2&from=2027-05-10&to=2027-05-03&g=2,2", "?homes=1,2&from=2027-05-03&to=2027-05-10&g=2", "?homes=1,2&from=2027-05-03&to=2027-05-10&g=2,0", "?homes=1,2&from=2027-05-03&to=2027-05-10&g=2,2&x=1"])
    assert.equal(parseSplitQuery(bad).ok, false, bad);
  assert.match(togetherText(3), /three separate bookings/); assert.match(togetherText(3), /still stand under their own terms\./);
});

test("with a third home, home 2's approved payment offers home 3, and 'all booked' comes after home 3", async () => {
  const { splitNext } = await import("../public/checkout.js");
  const T3 = "c".repeat(43), s = memory();
  writeSplit(s, { a: T1, b: T2, c: T3, stage: "a", bName: "Villa D", bLink: "checkout.html?listing=2", cName: "Villa A", cLink: "checkout.html?listing=3" });
  let sp = readSplit(s);
  assert.equal(splitStep(sp, T1, "authorized"), "next"); assert.equal(splitNext(sp).token, T2);
  writeSplit(s, { ...sp, stage: "b" }); sp = readSplit(s);
  assert.equal(splitStep(sp, T2, "complete"), "next"); assert.equal(splitNext(sp).token, T3); assert.equal(splitNext(sp).name, "Villa A");
  writeSplit(s, { ...sp, stage: "c" }); sp = readSplit(s);
  assert.equal(splitStep(sp, T3, "confirming"), null); assert.equal(splitStep(sp, T3, "complete"), "done"); assert.equal(splitNext(sp), null);
  s.setItem(SPLIT_KEY, JSON.stringify({ a: T1, b: T2, stage: "c" })); assert.equal(readSplit(s), null);   // stage c without a third home: ignored
});
