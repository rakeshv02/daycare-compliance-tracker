// Run from this artifact: node scripts/test-inquiry-refresh.mjs
// Isolated component regression, following test-inquiry-payment's hook harness.
// No database, parent records, staff codes, or SMS providers are used.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { mapInquiryRow, formatChildAge } from "../lib/inquiries.ts";

let current;
const effects = [];
const cleanups = [];
const state = { saves: [], flags: [], tours: [], refreshes: 0, prompts: [] };
const depsEqual = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
globalThis.inquiryRefreshTest = {
  state,
  useState(initial) {
    const owner = current, index = owner.index++;
    if (!(index in owner.hooks)) owner.hooks[index] = typeof initial === "function" ? initial() : initial;
    return [owner.hooks[index], value => {
      owner.hooks[index] = typeof value === "function" ? value(owner.hooks[index]) : value;
      owner.dirty = true;
    }];
  },
  useMemo(fn, deps) {
    const index = current.index++, previous = current.hooks[index];
    if (!previous || !depsEqual(previous.deps, deps)) current.hooks[index] = { value: fn(), deps };
    return current.hooks[index].value;
  },
  useEffect(fn, deps) {
    const index = current.index++, previous = current.hooks[index];
    if (!previous || !depsEqual(previous, deps)) {
      current.hooks[index] = deps;
      effects.push(fn);
    }
  },
};
const virtual = source => ({ url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true });
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react" && /\/(waitlist-tracker|inquiry-detail-modal)\.tsx$/.test(context.parentURL ?? "")) {
      return virtual(`export const {useState,useMemo,useEffect}=globalThis.inquiryRefreshTest;
        export function useTransition(){return [false,fn=>fn()]}`);
    }
    if (specifier === "next/navigation") return virtual(`export const useRouter=()=>({refresh(){globalThis.inquiryRefreshTest.state.refreshes++}})`);
    if (specifier === "@/lib/actions") return virtual(`
      const {state}=globalThis.inquiryRefreshTest;
      export async function saveInquiryDetails(...args){state.saves.push(args)}
      export async function setFlag(...args){state.flags.push(args)}
      export async function markTourCompleted(...args){state.tours.push(args);return {ok:true}}
      export function resendThankYou(){throw Error("Unexpected resend")}
      export function deleteInquiry(){throw Error("Unexpected deletion")}
    `);
    if (specifier === "@/lib/inquiries") return next(new URL("../lib/inquiries.ts", import.meta.url).href, context);
    if (specifier === "./inquiry-detail-modal") return next(`${specifier}.tsx`, context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if (/\/(waitlist-tracker|inquiry-detail-modal)\.tsx$/.test(url)) return {
      format: "module", shortCircuit: true,
      source: ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
      }).outputText,
    };
    return next(url, context);
  },
});
const { default: WaitlistTracker } = await import("../components/waitlist-tracker.tsx");
const { InquiryDetailModal } = await import("../components/inquiry-detail-modal.tsx");

function find(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  for (const child of [node.props?.children].flat(Infinity)) {
    const match = find(child, predicate);
    if (match) return match;
  }
  return null;
}
const text = node => typeof node === "string" ? node
  : [node?.props?.children].flat(Infinity).map(child => typeof child === "string" ? child : child && text(child)).join("");
const button = (tree, label) => find(tree, n => n.type === "button" && text(n) === label);
const input = (tree, id) => find(tree, n => n.props?.id === id);
const field = (tree, label) => {
  const group = find(tree, n => n.type === "div" && [n.props.children].flat().some(c => c?.type === "label" && text(c) === label));
  return find(group, n => ["input", "select", "textarea"].includes(n.type));
};
const toggle = (tree, label) => find(tree, n => typeof n.type === "function" && n.props.label === label);
const change = (node, value) => { assert.ok(node, "Expected editable field"); node.props.onChange({ target: { value } }); };
const owner = () => ({ hooks: [], index: 0, dirty: false });

// Model React's per-component hook storage and key-based reconciliation.
// Parent effects settle before assertions; changing a child key drops its state.
function harness(inquiries) {
  const parent = owner();
  let child = null, childKey, list, modal;
  function render(next = inquiries) {
    inquiries = next;
    for (let pass = 0; pass < 10; pass++) {
      parent.index = 0; parent.dirty = false; current = parent;
      list = WaitlistTracker({ inquiries, sessionSite: "all" });
      const element = find(list, n => n.type === InquiryDetailModal);
      if (element) {
        if (!child || childKey !== element.key) { child = owner(); childKey = element.key; }
        child.index = 0; child.dirty = false; current = child;
        modal = InquiryDetailModal(element.props);
      } else { child = null; modal = null; }
      while (effects.length) {
        const cleanup = effects.shift()();
        if (typeof cleanup === "function") cleanups.push(cleanup);
      }
      if (!parent.dirty && !child?.dirty) return { list, modal };
    }
    throw Error("Component effects did not settle");
  }
  return { render, open(index = 0) {
    const { list } = render();
    const buttons = [];
    function visit(n) {
      if (!n || typeof n !== "object") return;
      if (n.type === "button" && text(n) === "Details") buttons.push(n);
      [n.props?.children].flat(Infinity).forEach(visit);
    }
    visit(list); buttons[index].props.onClick();
    return render().modal;
  }, close() { modal.props.onClick(); return render(); } };
}
const fixture = (id, site) => mapInquiryRow({
  id, site, parent_first: "Fixture", parent_last: `Family${id}`, phone: "555",
  created_at: "2026-01-01", tour_completed: false, enrolled: false,
  teacher_notified: false, registration_paid: false, ccs_approved: false,
  flagged: false, notes: "Opening note", start_date: "2026-10-01",
});
globalThis.window = { prompt() { state.prompts.push("asked"); return "fixture-code"; } };
const settleActions = () => new Promise(resolve => setImmediate(resolve));

for (const site of ["Noah's Arks", "Light House Academy"]) {
  const initialTours = state.tours.length;
  const original = fixture(1, site), other = fixture(2, site);
  const app = harness([original, other]);
  let modal = app.open();
  change(field(modal, "Start date"), "2026-12-01");
  change(field(modal, "Assigned classroom"), "Fixture classroom");
  change(field(modal, "Registration type"), "CCS/Subsidy");
  change(field(modal, "Paperwork returned"), "2026-11-20");
  toggle(modal, "Not enrolled yet").props.onChange(true);
  toggle(modal, "Registration paid").props.onChange(true);
  change(field(modal, "Notes"), "Unsaved fixture note");
  change(input(modal, "receipt-1"), "DRAFT001");
  change(input(modal, "payment-date-1"), "2026-11-25");

  // Even identical selected data arrives as a new object on an unrelated refresh.
  modal = app.render([{ ...original }, { ...other, notes: "Other family changed" }]).modal;
  assert.equal(input(modal, "receipt-1").props.value, "DRAFT001", "Refresh must not remount the dirty dialog");
  assert.equal(field(modal, "Start date").props.value, "2026-12-01");
  assert.equal(field(modal, "Assigned classroom").props.value, "Fixture classroom");
  assert.equal(field(modal, "Registration type").props.value, "CCS/Subsidy");
  assert.equal(field(modal, "Paperwork returned").props.value, "2026-11-20");
  assert.equal(field(modal, "Notes").props.value, "Unsaved fixture note");
  assert.equal(input(modal, "payment-date-1").props.value, "2026-11-25");
  assert.equal(toggle(modal, "Enrolled").props.checked, true);
  assert.equal(toggle(modal, "Registration paid").props.checked, true);
  assert.ok(button(modal, "Mark tour complete + send thank-you text"), "Enrollment/receipt editing cannot complete a tour");
  assert.equal(state.tours.length, initialTours);

  // Separate code-protected flag and tour actions may themselves cause refreshes.
  find(modal, n => typeof n.type === "function" && typeof n.props.label === "object" && text(n.props.label).includes("Flag this family")).props.onChange(true);
  await settleActions();
  modal = app.render().modal;
  assert.ok(text(modal).includes("Saved ✓"));
  const flagged = { ...original, flagged: true, teacherNotified: true };
  modal = app.render([flagged, { ...other }]).modal;
  assert.equal(input(modal, "receipt-1").props.value, "DRAFT001");
  assert.ok(find(modal, n => typeof n.type === "function" && text(n.props.label).includes("Flagged — do not enroll")).props.checked);
  change(find(modal, n => n.type === "textarea" && n.props.placeholder?.startsWith("Optional: why")), "Fixture flag reason");
  modal = app.render().modal;
  button(modal, "Save reason (asks for staff code)").props.onClick();
  await settleActions();
  modal = app.render([{ ...flagged, flagReason: "Fixture flag reason" }, other]).modal;
  button(modal, "Mark tour complete + send thank-you text").props.onClick();
  await settleActions();
  const latest = { ...flagged, flagReason: "Fixture flag reason", tourCompleted: true, thankYouSent: true };
  modal = app.render([latest, other]).modal;
  assert.ok(text(modal).includes("Tour completed"), "Read-only tour status should refresh without resetting edits");
  assert.ok(text(modal).includes("Text sent ✓"));
  assert.equal(input(modal, "receipt-1").props.value, "DRAFT001");
  await button(modal, "Save changes").props.onClick();
  const [id, changes, payment] = state.saves.at(-1);
  assert.equal(id, 1);
  assert.deepEqual(changes, {
    enrolled: true, start_date: "2026-12-01", registration_type: "CCS/Subsidy",
    assigned_classroom: "Fixture classroom", paperwork_returned_date: "2026-11-20",
    registration_paid: true, notes: "Unsaved fixture note",
  }, "Only local edits are saved; untouched teacher notification, flags, and tour changes must not be overwritten");
  assert.deepEqual(payment, { receiptNumber: "DRAFT001", paymentDate: "2026-11-25" });
  assert.equal(app.render().modal, null, "Successful save closes the dialog");

  const fresh = { ...latest, startDate: "2027-01-01", paymentReceiptNumber: "SERVER002", paymentDate: "2026-11-30", notes: "Fresh note" };
  app.render([fresh, other]);
  modal = app.open();
  assert.equal(field(modal, "Start date").props.value, "2027-01-01");
  assert.equal(input(modal, "receipt-1").props.value, "SERVER002");
  assert.equal(toggle(modal, "Teacher notified").props.checked, true);
  change(input(modal, "receipt-1"), "DISCARD");
  app.close();
  modal = app.open();
  assert.equal(input(modal, "receipt-1").props.value, "SERVER002", "Explicit close/reopen discards edits and uses current values");
  const saves = state.saves.length;
  await button(modal, "Save changes").props.onClick();
  assert.equal(state.saves.length, saves, "Reopened unchanged dialog is a no-op save");
  modal = app.open(1);
  assert.equal(input(modal, "receipt-2").props.value, "", "Different family starts with its own draft");
  change(field(modal, "Notes"), "Only local note");
  const otherUpdated = { ...other, paymentReceiptNumber: "REMOTE003", paymentDate: "2026-11-29", enrolled: true };
  modal = app.render([fresh, otherUpdated]).modal;
  await button(modal, "Save changes").props.onClick();
  assert.deepEqual(state.saves.at(-1), [2, { notes: "Only local note" }, undefined],
    "Untouched receipt and enrollment cannot revert another staff member's changes");
  modal = app.open(1);
  assert.equal(input(modal, "receipt-2").props.value, "REMOTE003");
  assert.equal(toggle(modal, "Enrolled").props.checked, true);
}
assert.equal(state.flags.length, 4);
assert.equal(state.tours.length, 2);
assert.equal(state.prompts.length, 6);

// Auto-refresh: polls every 15s while visible, refreshes on return to tab,
// skips hidden tabs and back-to-back focus+visibility events, and cleans up.
{
  let now = 1_000_000;
  const origDateNow = Date.now;
  Date.now = () => now;
  let intervalFn = null, intervalMs = null, cleared = false;
  const docListeners = new Map(), winListeners = new Map();
  globalThis.document = {
    visibilityState: "visible",
    addEventListener(type, fn) { docListeners.set(type, fn); },
    removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type); },
  };
  globalThis.window = {
    prompt: globalThis.window.prompt,
    setInterval(fn, ms) { intervalFn = fn; intervalMs = ms; return 42; },
    clearInterval(id) { if (id === 42) cleared = true; },
    addEventListener(type, fn) { winListeners.set(type, fn); },
    removeEventListener(type, fn) { if (winListeners.get(type) === fn) winListeners.delete(type); },
  };
  try {
    const before = state.refreshes;
    const autoApp = harness([fixture(1, "Noah's Arks")]);
    autoApp.render();
    assert.equal(intervalMs, 15_000);
    assert.ok(typeof intervalFn === "function");
    assert.ok(docListeners.has("visibilitychange"));
    assert.ok(winListeners.has("focus"));

    // Hidden tab does not refresh
    globalThis.document.visibilityState = "hidden";
    now += 15_000;
    intervalFn();
    assert.equal(state.refreshes, before);

    // Returning to visible tab refreshes once; immediate focus event is deduplicated
    globalThis.document.visibilityState = "visible";
    docListeners.get("visibilitychange")();
    winListeners.get("focus")();
    assert.equal(state.refreshes, before + 1);

    // Next 15s interval refreshes again while visible
    now += 15_000;
    intervalFn();
    assert.equal(state.refreshes, before + 2);

    while (cleanups.length) cleanups.pop()();
    assert.equal(cleared, true);
    assert.equal(docListeners.size, 0);
    assert.equal(winListeners.size, 0);
  } finally {
    Date.now = origDateNow;
    delete globalThis.document;
  }
}

// Child age formatting as of the checked date
{
  const checkedOn = new Date(2026, 11, 10); // 2026-12-10
  assert.equal(formatChildAge("2026-11-20", checkedOn), "Under 1 mo");
  assert.equal(formatChildAge("2026-11-10", checkedOn), "1 month");
  assert.equal(formatChildAge("2026-09-10", checkedOn), "3 months");
  assert.equal(formatChildAge("2026-09-11", checkedOn), "2 months");
  assert.equal(formatChildAge("2025-12-10", checkedOn), "1 yr");
  assert.equal(formatChildAge("2025-11-10", checkedOn), "1 yr 1 mo");
  assert.equal(formatChildAge("2025-09-10", checkedOn), "1 yr 3 mos");
  assert.equal(formatChildAge("2024-09-10", checkedOn), "2 yrs 3 mos");
  assert.equal(formatChildAge("2024-12-10", checkedOn), "2 yrs");
  assert.equal(formatChildAge("2027-01-01", checkedOn), null);
  assert.equal(formatChildAge("2026-02-30", checkedOn), null);
  assert.equal(formatChildAge(null, checkedOn), null);

  // Verify the Details modal displays computed age for both children
  const today = new Date();
  const fmtDate = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const child1Dob = fmtDate(today.getFullYear(), today.getMonth() + 1 - 3 <= 0 ? today.getMonth() + 13 - 3 : today.getMonth() + 1 - 3, 1);
  const child1DobYearAdjusted = today.getMonth() + 1 - 3 <= 0
    ? fmtDate(today.getFullYear() - 1, today.getMonth() + 13 - 3, 1)
    : child1Dob;
  const child2Dob = fmtDate(today.getFullYear() - 2, today.getMonth() + 1, 1);
  const familyWithKids = mapInquiryRow({
    id: 99, site: "Noah's Arks", parent_first: "Age", parent_last: "Test", phone: "555",
    created_at: "2026-01-01", tour_completed: false, enrolled: false,
    teacher_notified: false, registration_paid: false, ccs_approved: false,
    flagged: false,
    child1_first: "Baby", child1_last: "One", child1_birthday: child1DobYearAdjusted,
    child2_first: "Toddler", child2_last: "Two", child2_birthday: child2Dob,
  });
  const ageApp = harness([familyWithKids]);
  const ageModal = ageApp.open();
  const modalText = text(ageModal);
  assert.ok(modalText.includes(formatChildAge(child1DobYearAdjusted, today)), "Child 1 age should render in Details");
  assert.ok(modalText.includes(formatChildAge(child2Dob, today)), "Child 2 age should render in Details");
}

console.log("PASS: dirty enrollment/receipt survives refresh, auto-refresh polls/deduplicates/cleans up, child age renders for checked date, changed-only saves, fresh reopen, flags, and separate tour completion at both sites.");
