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
