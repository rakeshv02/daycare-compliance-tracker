// Run from this artifact: node --test scripts/test-inquiry-email.mjs
// Mocked mail provider: nothing is sent.
import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";

let reply, sent;
globalThis.mailTest = (message) => { sent = message; return reply(); };
registerHooks({
  resolve(s, context, next) {
    if (s === "resend") return { shortCircuit: true, url: "data:text/javascript,export class Resend{emails={send:m=>globalThis.mailTest(m)}}" };
    return next(s, context);
  },
});
const { sendInquiryCopy } = await import("../lib/inquiry-email.ts");
const data = { parentFirst: "Fixture", parentLast: "Parent", email: "" };
const send = (n = 7) => sendInquiryCopy(n, "Noah's Arks", data);

test("copy carries the number and only filled fields", async () => {
  reply = async () => ({ error: null });
  await send();
  assert.match(sent.subject, /#7 /);
  assert.match(sent.text, /Fixture Parent/);
  assert.doesNotMatch(sent.text, /Email:/);
});
test("an unconfirmed entry is clearly marked", async () => {
  reply = async () => ({ error: null });
  assert.equal(await send(null), true);
  assert.match(sent.subject, /ACTION NEEDED/);
  assert.match(sent.text, /could NOT confirm/);
});
for (const [name, fail] of [["rejection", async () => ({ error: { message: "no" } })], ["throw", async () => { throw Error("down"); }]]) {
  test(`provider ${name} never fails the saved inquiry`, async (t) => {
    t.mock.method(console, "error", () => {});
    reply = fail;
    assert.equal(await send(), false);
  });
}
test("a silent provider is abandoned after 5 seconds", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["setTimeout"] });
  reply = () => new Promise(() => {});
  const pending = send();
  t.mock.timers.tick(5_000);
  await pending;
});
