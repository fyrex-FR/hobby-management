// node extension/test-vinted-trace.mjs : le journal part avec le compte rendu.
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const store = {}, sent = [], hooks = {};
const chrome = {
  alarms: { create() {}, onAlarm: { addListener() {} } },
  storage: { session: { get: async () => ({ ...store }), set: async (v) => Object.assign(store, v) } },
  tabs: { get: async () => ({ url: "https://www.vinted.fr/items/new", active: false }), remove: async () => {} },
  webRequest: { onCompleted: { addListener: (f) => { hooks.done = f; } }, onErrorOccurred: { addListener() {} } },
};
const ctx = vm.createContext({ chrome, URL, console, setTimeout,
  vintedSession: async () => store.vintedSession || null,
  extensionApi: async (path, o) => sent.push(JSON.parse(o.body)) });
vm.runInContext(fs.readFileSync(new URL("./vinted-auto.js", import.meta.url), "utf8"), ctx);
store.vintedSession = { tabId: 7, auto: { itemId: "i", startedAt: Date.now() } };
ctx.traceAdd(7, "a"); ctx.traceAdd(7, "b"); ctx.traceAdd(8, "autre onglet");
hooks.done({ tabId: 7, method: "POST", url: "https://www.vinted.fr/api/v2/item_upload/items?x=1", statusCode: 400 });
hooks.done({ tabId: 7, method: "GET", url: "https://www.vinted.fr/api/v2/x", statusCode: 200 });
await ctx.autoFinish(store.vintedSession, { state: "check" }, { keepTab: true });
assert.deepStrictEqual(sent[0].trace.map((e) => e.step), ["a", "b", "réseau", "fin"]);
assert.match(sent[0].trace[2].data, /"status":400/);
assert.doesNotMatch(sent[0].trace[2].data, /x=1/);
console.log("journal : tous les scénarios passent");
