/* Miami headcount: budgets stay private, only the author can edit, only the
   owner's key opens the admin route, and the real form drives the real worker. */
const fs = require("fs"), path = require("path"), vm = require("vm");
const { JSDOM } = require("jsdom");
const ROOT = path.resolve(__dirname, "..");
const KEY = "test-key", crypto = require("crypto");
const src = fs.readFileSync(path.join(ROOT, "worker-entry.js"), "utf8")
  .replace(/export default/, "globalThis.__worker =")
  .replace(/MMW_ADMIN = "[0-9a-f]{64}"/, `MMW_ADMIN = "${crypto.createHash("sha256").update(KEY).digest("hex")}"`);
const ctx = { Response, Request, URL, TextEncoder, crypto: crypto.webcrypto, console };
ctx.globalThis = ctx; vm.createContext(ctx); vm.runInContext(src, ctx);

const store = new Map();
const PICKS = {
  async get(k, t) { const v = store.get(k); return v ? (t === "json" ? JSON.parse(v.v) : v.v) : null; },
  async put(k, v, o) { store.set(k, { v, o }); },
  async delete(k) { store.delete(k); },
  async list({ prefix }) { return { keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([name, x]) => ({ name, metadata: x.o.metadata })) }; }
};
const call = (p, method = "GET", body, headers) => ctx.__worker.fetch(new Request("https://x" + p, { method, headers, body: body && JSON.stringify(body) }), { PICKS });
let bad = 0;
const ck = (l, g, w) => { const ok = JSON.stringify(g) === JSON.stringify(w); if (!ok) bad++; console.log((ok ? "  ok " : "  FAIL ") + l + (ok ? "" : " got " + JSON.stringify(g) + " want " + JSON.stringify(w))); };
const tick = () => new Promise(r => setTimeout(r, 40));
const auth = { Authorization: "Bearer " + KEY };

(async () => {
  const A = "a".repeat(32), B = "b".repeat(32);
  const base = { token: A, name: "Ana", status: "in", arrive: "2027-03-24", leave: "2027-03-28", budget: 137, room: "bed", note: "secretnote" };
  const posted = await (await call("/miami-api", "POST", base)).text();
  await call("/miami-api", "POST", { ...base, token: B, name: "Ben", budget: null });
  const pub = await (await call("/miami-api")).text();
  ck("public list has both", JSON.parse(pub).people.length, 2);
  ck("public fields", Object.keys(JSON.parse(pub).people[0]).sort(), ["arrive", "id", "leave", "name", "status"]);
  ck("nothing private or secret in public", /137|secretnote|budget|room|a{32}/.test(pub + posted), false);
  ck("admin without key", (await call("/miami-api/admin")).status, 401);
  ck("admin with wrong key", (await call("/miami-api/admin", "GET", null, { Authorization: "Bearer nope" })).status, 401);
  ck("delete without key", (await call("/miami-api/admin", "DELETE", { id: JSON.parse(posted).person.id })).status, 401);
  let adm = (await (await call("/miami-api/admin", "GET", null, auth)).json()).people;
  ck("admin sees budgets", adm.map(x => x.budget), [137, null]);
  await call("/miami-api", "POST", { ...base, budget: 90 });
  await call("/miami-api", "POST", { ...base, token: JSON.parse(posted).person.id, name: "Mallory" });
  adm = (await (await call("/miami-api/admin", "GET", null, auth)).json()).people;
  ck("update edits in place, public id cannot edit", adm.filter(x => x.name === "Ana").map(x => x.budget), [90]);
  ck("bad token refused", (await call("/miami-api", "POST", { ...base, token: "x" })).status, 400);
  ck("null body refused", (await call("/miami-api", "POST", null)).status, 400);
  await call("/miami-api", "POST", { ...base, status: "out" });
  adm = (await (await call("/miami-api/admin", "GET", null, auth)).json()).people;
  ck("out clears dates and budget", adm.filter(x => x.name === "Ana").map(x => [x.arrive, x.budget]), [["", null]]);
  ck("replies expire", [...store.values()].every(x => x.o.expiration === Date.UTC(2027, 4, 1) / 1000), true);
  await call("/miami-api/admin", "DELETE", { id: JSON.parse(posted).person.id }, auth);
  ck("admin can remove", store.size, 2);

  // The real pages.
  store.clear();
  const open = (file, url) => new JSDOM(fs.readFileSync(path.join(ROOT, "public", file), "utf8"), {
    url, runScripts: "dangerously", beforeParse(w) {
      w.crypto.getRandomValues = a => crypto.webcrypto.getRandomValues(a);
      w.confirm = () => true;
      w.fetch = (p, o = {}) => ctx.__worker.fetch(new Request("https://x" + p, o), { PICKS });
    }
  }).window;
  const w = open("miami.html", "https://x/miami"), $ = i => w.document.getElementById(i);
  await tick();
  const send = async () => { $("f").dispatchEvent(new w.Event("submit", { cancelable: true })); await tick(); };
  await send(); ck("needs a name", $("msg").textContent, "Add your name first.");
  $("name").value = "Cy <b>"; await send(); ck("needs dates", store.size, 0);
  const tap = d => w.document.querySelector(`[data-d="${d}"]`).click();
  const cal = [...w.document.querySelectorAll("[data-d]")].map(x => x.dataset.d);
  ck("calendar ends on the 30th", cal[cal.length - 1], "2027-03-30");
  ck("trip dates marked", [...w.document.querySelectorAll(".mmw")].length, 9);
  tap("2027-03-25"); tap("2027-03-29"); ck("nights counted", /4 nights$/.test($("when").textContent), true);
  $("budget").value = "150"; await send();
  ck("form saved", [...store.values()].map(x => { const v = JSON.parse(x.v); return [v.name, v.arrive, v.leave, v.budget]; }), [["Cy  b", "2027-03-25", "2027-03-29", 150]]);
  ck("own row shown", $("list").children.length, 1);
  ck("crew list hides budget", /150/.test($("crew").textContent), false);
  w.document.querySelector('[data-v="nicoliving"]').click(); $("budget").value = "160"; await send(); ck("second send updates", store.size, 1);

  // Someone with no budget must not be assumed to pay the lowest one.
  const extra = { ...base, token: "c".repeat(32), name: "Di", arrive: "2027-03-25", leave: "2027-03-26", budget: null };
  await call("/miami-api", "POST", extra);
  let a = open("miami-admin.html", "https://x/miami-admin#" + KEY); await tick();
  const cell = () => a.document.querySelector("#nights tr td:last-child").textContent;
  ck("blank budget not counted", cell(), "$1601 of 2 answered");
  await call("/miami-api", "POST", { ...extra, budget: 100 });
  a = open("miami-admin.html", "https://x/miami-admin#" + KEY); await tick();
  ck("two budgets: lowest times two", cell(), "$200");
  await call("/miami-api/admin", "DELETE", { id: [...store.keys()].find(k => JSON.parse(store.get(k).v).name === "Di").slice(6) }, auth);
  a = open("miami-admin.html", "https://x/miami-admin#" + KEY); await tick();
  ck("admin nights", a.document.querySelectorAll("#nights tr").length, 4);
  ck("admin budget shown", /\$160/.test(a.document.getElementById("people").textContent), true);
  ck("admin shows Nico option", /Wants Nico's living room/.test(a.document.getElementById("people").textContent), true);
  a.document.querySelector("#people button").click(); await tick(); ck("admin remove", store.size, 0);
  const n = open("miami-admin.html", "https://x/miami-admin"); await tick();
  ck("no key, no data", n.document.getElementById("all").hidden, true);
  console.log(bad ? "FAIL miami " + bad : "miami clean"); process.exit(bad ? 1 : 0);
})();
