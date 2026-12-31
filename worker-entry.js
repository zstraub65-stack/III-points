/**
 * III Points shared schedule.
 *
 * Serves the API at /picks and hands everything else to the static files in
 * public/. Page and API share one domain, so the page needs no configuring and
 * the browser needs no CORS.
 *
 *   GET  /picks?board=miamiii   -> { board, people: [ {person, name, sets, updated} ] }
 *   POST /picks?board=miamiii   <- { person, name, sets: ["fri|Hamdi", ...] }
 *   POST /picks?board=miamiii   <- { person, leave: true }   removes that person
 *
 * STORAGE: one KV key per board holding every member, so a read is a single
 * get(). The earlier design kept a key per person, which meant a list() on every
 * poll — and KV's free tier allows only 1,000 list operations a day, about 1.7
 * hours of one person having the page open. Writes read-modify-write the board
 * key; a write only ever touches the author's own entry, so the worst case of
 * two people saving in the same instant is that one of them re-saves.
 */

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const clean = (s, max) => String(s || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, max);

// Boards expire 60 days after the last write, so old festivals clear themselves out.
const TTL = 60 * 60 * 24 * 60;

const keyFor = board => "board:" + board;
const legacyPrefix = board => "b:" + board + ":";

/** Read a board. Falls back once to the old per-person keys and upgrades them. */
async function readBoard(env, board) {
  const agg = await env.PICKS.get(keyFor(board), "json");
  if (agg && agg.people) return agg;

  // One-time migration off the old layout. Costs a single list, then never again.
  const listed = await env.PICKS.list({ prefix: legacyPrefix(board), limit: 200 });
  const people = {};
  for (const k of listed.keys) {
    const row = await env.PICKS.get(k.name, "json");
    if (row && row.person) {
      people[row.person] = { name: row.name || "", sets: row.sets || [], updated: row.updated || 0 };
    }
  }
  const migrated = { people };
  if (listed.keys.length) {
    await env.PICKS.put(keyFor(board), JSON.stringify(migrated), { expirationTtl: TTL });
  }
  return migrated;
}

function asList(agg) {
  return Object.entries(agg.people || {})
    .map(([person, v]) => ({ person, name: v.name || "", sets: v.sets || [], at: v.at || null, ack: v.ack || 0, updated: v.updated || 0 }))
    .sort((a, b) => (a.updated || 0) - (b.updated || 0));
}

async function handlePicks(request, env, url) {
  if (!env.PICKS) return json({ error: "kv_not_bound" }, 500);

  const board = clean(url.searchParams.get("board"), 32).toLowerCase();
  if (!board) return json({ error: "missing_board" }, 400);

  if (request.method === "GET") {
    const agg = await readBoard(env, board);
    return json({ board, people: asList(agg), rally: agg.rally || null });
  }

  if (request.method === "POST") {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: "bad_json" }, 400); }

    const person = clean(body.person, 40);
    if (!person) return json({ error: "missing_person" }, 400);

    const agg = await readBoard(env, board);
    agg.people = agg.people || {};

    // Who has left. Their writes are refused until they rejoin, otherwise the
    // next POST from a still-open browser silently puts them back.
    agg.gone = agg.gone || {};
    const markGone = (id) => {
      delete agg.people[id];
      agg.gone[id] = Date.now();
      const ids = Object.keys(agg.gone);
      if (ids.length > 100) {
        ids.sort((x, y) => agg.gone[x] - agg.gone[y]);
        ids.slice(0, ids.length - 100).forEach((id2) => delete agg.gone[id2]);
      }
    };

    if (body.leave) {
      markGone(person);
      await env.PICKS.put(keyFor(board), JSON.stringify(agg), { expirationTtl: TTL });
      return json({ ok: true, removed: true, left: true });
    }

    // Removing somebody else, by their id. The board has no accounts, so any
    // member can do this; it is the same trust level as editing the board at all.
    if (typeof body.remove === "string" && body.remove) {
      const target = clean(body.remove, 40);
      if (!target) return json({ error: "bad_target" }, 400);
      markGone(target);
      await env.PICKS.put(keyFor(board), JSON.stringify(agg), { expirationTtl: TTL });
      return json({ ok: true, removed: true, person: target });
    }

    // Coming back is deliberate and clears the mark.
    if (body.rejoin) delete agg.gone[person];

    // Anyone who left stays gone, whatever their browser tries to send.
    if (agg.gone[person]) return json({ ok: true, blocked: true });

    // A rally belongs to the board, not to whoever set it. One at a time:
    // setting a new one replaces the old, and null clears it.
    if ("rally" in body) {
      const r = body.rally;
      const clean2 = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001F<>]/g, "").trim().slice(0, max);
      if (r && (r.where || r.when)) {
        agg.rally = {
          where: clean2(r.where, 40),
          when: Number(r.when) || 0,          // epoch ms of the meeting time
          note: clean2(r.note, 60),
          by: person,
          byName: clean2(r.byName, 24),
          t: Date.now()
        };
      } else {
        agg.rally = null;
      }
      await env.PICKS.put(keyFor(board), JSON.stringify(agg), { expirationTtl: TTL });
      return json({ ok: true, rally: agg.rally });
    }

    const prev = agg.people[person] || {};
    const next = { name: prev.name || "", sets: prev.sets || [], at: prev.at || null, ack: prev.ack || 0 };

    // ack is the t of the rally this person said they were in for, so an old
    // acknowledgement does not count towards a newer rally.
    if ("ack" in body) next.ack = Number(body.ack) || 0;

    // Names are typed by whoever opens the link. Stored as plain text; the page
    // renders them with textContent and never as markup.
    if (body.name !== undefined) {
      next.name = String(body.name || "").replace(/[\u0000-\u001F<>]/g, "").trim().slice(0, 24);
    }

    if (Array.isArray(body.sets)) {
      next.sets = body.sets.filter(x => typeof x === "string" && x.length <= 80).slice(0, 400);
    }

    // "at" is a live check-in: the set this person says they are at right now.
    // Passing null clears it. The page decides when a check-in has gone stale.
    if ("at" in body) {
      const a = body.at;
      if (a && typeof a.s === "string" && a.s.length <= 80) {
        next.at = { s: a.s, t: Number(a.t) || Date.now(), fire: !!a.fire };
        // p is where in the crowd: [col, row] on a 4x4 grid, stage at the top.
        if (Array.isArray(a.p) && a.p.length === 2) {
          const c = Math.round(Number(a.p[0])), r = Math.round(Number(a.p[1]));
          if (c >= 0 && c <= 3 && r >= 0 && r <= 3) next.at.p = [c, r];
        }
        // n is a short landmark note, which beats coordinates for finding someone.
        if (typeof a.n === "string") {
          const n = a.n.replace(/[\u0000-\u001F<>]/g, "").trim().slice(0, 24);
          if (n) next.at.n = n;
        }
      } else {
        next.at = null;
      }
    }

    next.updated = Date.now();
    agg.people[person] = next;

    // Guard against one board growing without bound.
    const ids = Object.keys(agg.people);
    if (ids.length > 200) {
      ids.sort((x, y) => (agg.people[x].updated || 0) - (agg.people[y].updated || 0));
      ids.slice(0, ids.length - 200).forEach(id => delete agg.people[id]);
    }

    await env.PICKS.put(keyFor(board), JSON.stringify(agg), { expirationTtl: TTL });
    return json({ ok: true, saved: next.sets.length });
  }

  return json({ error: "method_not_allowed" }, 405);
}

/**
 * Miami Music Week headcount. Page at /miami, owner's page at /miami-admin.
 *
 *   GET    /miami-api         names, status and dates. Never budgets.
 *   POST   /miami-api         save one reply, identified by a secret browser token
 *   GET    /miami-api/admin   everything (needs the owner's key)
 *   DELETE /miami-api/admin   { id } removes one reply
 *
 * PRIVACY: budget, room setup and note live only in the KV value. The public
 * read is built from KV metadata alone and never opens a value, so it has no
 * private field to leak. Keep it that way.
 *
 * One key per person, unlike boards, because a dozen people answering the same
 * group text would overwrite each other in a shared key. That costs one list()
 * per page load, which is fine only because the page never polls.
 */
const MMW = "mmw27:";
const MMW_EXPIRES = Date.UTC(2027, 4, 1) / 1000;   // replies delete themselves 1 May 2027
// SHA-256 of the owner's key. The key itself is random and is not in this repo.
const MMW_ADMIN = "a117dddc8eae843a9f961e565c54ec7bce6cbaae7f5f8fda34cf9fbe94d5b734";

async function sha256(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function handleMiami(request, env, url) {
  if (!env.PICKS) return json({ error: "kv_not_bound" }, 500);
  const text = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001F<>]/g, " ").trim().slice(0, max);
  const list = async () => (await env.PICKS.list({ prefix: MMW, limit: 100 })).keys;
  const readBody = async () => { try { return (await request.json()) || {}; } catch (e) { return {}; } };

  if (url.pathname === "/miami-api/admin") {
    const key = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
    if ((await sha256(key)) !== MMW_ADMIN) return json({ error: "unauthorized" }, 401);
    if (request.method === "GET") {
      const rows = await Promise.all((await list()).map(async (k) => {
        const v = await env.PICKS.get(k.name, "json");
        return v && { id: k.name.slice(MMW.length), ...v };
      }));
      return json({ people: rows.filter(Boolean).sort((a, b) => a.updated - b.updated) });
    }
    if (request.method === "DELETE") {
      const id = clean((await readBody()).id, 32);
      if (!id) return json({ error: "missing_id" }, 400);
      await env.PICKS.delete(MMW + id);
      return json({ ok: true });
    }
    return json({ error: "method_not_allowed" }, 405);
  }

  if (request.method === "GET") {
    return json({ people: (await list()).map((k) => ({ id: k.name.slice(MMW.length), ...k.metadata })) });
  }
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  const b = await readBody();
  if (!/^[0-9a-f]{32}$/.test(b.token || "")) return json({ error: "bad_token" }, 400);
  const name = text(b.name, 24);
  if (!name) return json({ error: "missing_name" }, 400);
  if (!["in", "maybe", "out"].includes(b.status)) return json({ error: "bad_status" }, 400);

  const out = b.status === "out";
  const day = (v) => (typeof v === "string" && /^2027-0[34]-\d\d$/.test(v) ? v : "");
  let arrive = out ? "" : day(b.arrive), leave = out ? "" : day(b.leave);
  if (!arrive || !leave || leave <= arrive) arrive = leave = "";
  const n = Math.round(Number(b.budget));

  const shared = { name, status: b.status, arrive, leave };
  const secret = {
    budget: !out && b.budget != null && n > 0 && n <= 5000 ? n : null,
    room: !out && ["share", "bed", "room", "nicobed", "nicoliving"].includes(b.room) ? b.room : "",
    note: out ? "" : text(b.note, 200),
    updated: Date.now(),
  };
  // The public id is a hash, so seeing it does not let anyone edit the reply.
  const id = (await sha256(b.token)).slice(0, 32);
  await env.PICKS.put(MMW + id, JSON.stringify({ ...shared, ...secret }), { metadata: shared, expiration: MMW_EXPIRES });
  return json({ ok: true, person: { id, ...shared } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/picks") return handlePicks(request, env, url);
    if (url.pathname === "/miami-api" || url.pathname === "/miami-api/admin") return handleMiami(request, env, url);

    // Everything else is the page itself.
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("Not found", { status: 404 });
  },
};
