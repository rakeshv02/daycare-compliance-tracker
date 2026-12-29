// Run from this artifact: node scripts/test-inquiry-submit.mjs
// Renders the parent form with a mocked server action. No database or network.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";

let hooks = [], index = 0, reply, work;
globalThis.submitTest = {
  useState(initial) {
    const i = index++;
    if (!(i in hooks)) hooks[i] = initial;
    return [hooks[i], v => { hooks[i] = typeof v === "function" ? v(hooks[i]) : v; }];
  },
  useTransition: () => [false, fn => { work = fn(); }],
  submit: async () => reply,
};
const virtual = code => ({ url: "data:text/javascript," + encodeURIComponent(code), shortCircuit: true });
registerHooks({
  resolve(s, context, next) {
    if (s === "react" && context.parentURL?.endsWith("/inquiry-form.tsx")) return virtual(
      "export const {useState,useTransition}=globalThis.submitTest;export const useEffect=()=>{};export const useRef=v=>({current:v})");
    if (s === "@/lib/actions") return virtual("export const submitInquiry=(...a)=>globalThis.submitTest.submit(...a)");
    return next(s, context);
  },
  load(url, context, next) {
    if (!url.endsWith("/inquiry-form.tsx")) return next(url, context);
    return { format: "module", shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"),
      { compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } }).outputText };
  },
});
const { InquiryForm } = await import("../components/inquiry-form.tsx");
const render = () => { index = 0; return InquiryForm({ site: "Noah's Arks", siteSlug: "noahs" }); };
function all(node, out = []) {
  if (node && typeof node === "object") { out.push(node); [node.props?.children].flat(Infinity).forEach(c => all(c, out)); }
  return out;
}
const text = () => JSON.stringify(render());
async function submit(serverReply) {
  hooks = []; reply = serverReply;
  const inputs = () => all(render()).filter(n => n.type === "input");
  for (const [i, value] of [[0, "Fixture"], [1, "Parent"], [2, "5550000000"]]) inputs()[i].props.onChange({ target: { value } });
  inputs().find(n => n.props.type === "checkbox").props.onChange({ target: { checked: true } });
  all(render()).find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  await work; await new Promise(r => setImmediate(r));
}

await submit(undefined); // what an out-of-date page receives
assert.ok(!text().includes("Thank you!"), "Unconfirmed submission must not look successful");
assert.ok(text().includes("NOT confirmed as saved"));
assert.ok(text().includes("Fixture"), "Typed details stay on screen");
await submit({ saved: true });
assert.ok(text().includes("Thank you!"));
console.log("PASS: Thank you appears only after a confirmed save; typed details are kept otherwise.");
