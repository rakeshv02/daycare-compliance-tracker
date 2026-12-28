// Run: node --experimental-strip-types --test scripts/test-sms-timeout.mjs
// All SMS/network, database and staff identity dependencies are mocked.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";

process.env.VOIPMS_API_USERNAME = "fake-test-user";
process.env.VOIPMS_API_PASSWORD = "fake-test-password";
process.env.VOIPMS_DID = "2025550100";
globalThis.fetch = async () => { throw new Error("Unmocked network request blocked"); };
globalThis.smsTest = {};

const mocks = {
  "next-auth": "export const getServerSession = async () => null;",
  "next/cache": "export const revalidatePath = path => globalThis.smsTest.refreshed.push(path);",
  "./db": "export default {query: (...args) => globalThis.smsTest.query(...args)};",
  "./auth": "export const authOptions = {};",
  "./staff": "export const STAFF_BASE = [];",
  "./staff-codes": 'export const staffNameForCode = code => code === "test-valid" ? "Test Staff" : null;',
  "./attendance-matching": "export const reconcileUnmatchedAttendance = async () => {};",
};
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (mocks[specifier] && context.parentURL?.endsWith("/actions.ts")) {
      return { url: `data:text/javascript,${encodeURIComponent(mocks[specifier])}`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});
const { sendSms } = await import("../lib/sms.ts");
const { markTourCompleted, resendThankYou } = await import("../lib/actions.ts");

beforeEach(() => {
  globalThis.smsTest = {
    calls: [], refreshed: [], completed: false, sent: false, error: null, audits: [],
    async query(sql, params = []) {
      this.calls.push(sql);
      if (sql.startsWith("SELECT site")) return { rows: [{ site: "Noah's Arks" }] };
      if (sql.startsWith("SELECT parent_first")) {
        return { rows: [{ parent_first: "Test", phone: "2025550101", child1_first: null, child2_first: null }] };
      }
      if (sql.includes("SET tour_completed = true")) this.completed = true;
      else if (sql.includes("SET thank_you_sent = true")) { this.sent = true; this.error = null; }
      else if (sql.includes("SET thank_you_error")) this.error = params[0];
      else if (sql.includes("INSERT INTO inquiry_audit_log")) this.audits.push(params);
      else throw new Error(`Unexpected SQL: ${sql}`);
      return { rows: [] };
    },
  };
});

function delayedFetch(t, phase) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url, options) => {
    signal = options.signal;
    const pending = () => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    if (phase === "headers") return pending();
    return { ok: true, json: pending };
  });
  return { fetchMock, signal: () => signal };
}

function assertUncertain(result) {
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out.*Delivery is uncertain.*may already have been sent/);
  assert.match(result.error, /Check VoIP.ms before manually resending/);
  assert.match(result.error, /No automatic retry/);
}

for (const phase of ["headers", "body"]) {
  test(`slow ${phase} abort after 45 seconds, report uncertainty and never retry`, async (t) => {
    const slow = delayedFetch(t, phase);
    let settled = false;
    const pending = sendSms("2025550101", "Test").then(result => { settled = true; return result; });
    await Promise.resolve();
    t.mock.timers.tick(44_999);
    await Promise.resolve();
    assert.equal(settled, false);
    t.mock.timers.tick(1);
    assertUncertain(await pending);
    assert.equal(slow.signal().aborted, true);
    t.mock.timers.tick(60_000);
    assert.equal(slow.fetchMock.mock.callCount(), 1);
  });
}

for (const [name, response, expected] of [
  ["success", { ok: true, json: async () => ({ status: "success" }) }, { ok: true }],
  ["HTTP error", { ok: false, status: 503 }, { ok: false, error: "VoIP.ms HTTP error 503" }],
  ["provider rejection", { ok: true, json: async () => ({ status: "invalid_dst" }) }, { ok: false, error: "VoIP.ms error: invalid_dst" }],
  ["invalid JSON", { ok: true, json: async () => { throw new SyntaxError("Invalid JSON"); } }, { ok: false, error: "VoIP.ms error: unknown response" }],
]) {
  test(`${name} retains its result and clears the timeout`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let signal;
    const fetchMock = t.mock.method(globalThis, "fetch", async (_url, options) => {
      signal = options.signal;
      return response;
    });
    assert.deepEqual(await sendSms("+1 (202) 555-0101", "Test"), expected);
    t.mock.timers.tick(60_000);
    assert.equal(signal.aborted, false);
    assert.equal(fetchMock.mock.callCount(), 1);
  });
}

for (const [action, auditName] of [
  [markTourCompleted, "mark_tour_complete"],
  [resendThankYou, "resend_thank_you"],
]) {
  test(`${auditName}: timeout preserves tour state and logs staff identity and uncertainty`, async (t) => {
    const state = globalThis.smsTest;
    state.completed = action === resendThankYou;
    const slow = delayedFetch(t, "body");
    const pending = action(7, "test-valid");
    // Let the action finish its mocked database awaits and reach body parsing.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(slow.fetchMock.mock.callCount(), 1);
    assert.equal(state.completed, true);
    t.mock.timers.tick(45_000);
    const result = await pending;
    assertUncertain(result);
    assert.equal(state.completed, true);
    assert.equal(state.sent, false);
    assert.equal(state.error, result.error);
    assert.deepEqual(state.audits, [[7, auditName, "Test Staff", `Thank-you text not confirmed: ${result.error}`]]);
    assert.deepEqual(state.refreshed, ["/dashboard/waitlist"]);
    assert.equal(slow.fetchMock.mock.callCount(), 1);
  });

  test(`${auditName}: invalid staff code prevents writes and sending`, async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch");
    await assert.rejects(action(7, "invalid-test-code"), /Invalid staff code/);
    assert.deepEqual(globalThis.smsTest.calls, []);
    assert.equal(fetchMock.mock.callCount(), 0);
  });

  test(`${auditName}: confirmed success still saves and audits the send`, async (t) => {
    const fetchMock = t.mock.method(globalThis, "fetch", async () => ({
      ok: true, json: async () => ({ status: "success" }),
    }));
    assert.deepEqual(await action(7, "test-valid"), { ok: true });
    assert.equal(globalThis.smsTest.sent, true);
    assert.deepEqual(globalThis.smsTest.audits, [[7, auditName, "Test Staff", "Thank-you text sent"]]);
    assert.equal(fetchMock.mock.callCount(), 1);
  });
}
