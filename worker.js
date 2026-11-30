/**
 * LogiMind AI — complete backend in ONE file (Cloudflare Worker + D1 database)
 *
 * ── SETUP (5 commands) ────────────────────────────────────────────────
 * 1.  npm i -g wrangler && wrangler login
 * 2.  wrangler d1 create logimind-db          (copy the database_id it prints)
 * 3.  Create wrangler.toml next to this file:
 *
 *       name = "logimind-api"
 *       main = "worker.js"
 *       compatibility_date = "2024-11-01"
 *       [[d1_databases]]
 *       binding = "DB"
 *       database_name = "logimind-db"
 *       database_id = "PASTE_ID_HERE"
 *       # optional: [vars]  ALLOWED_ORIGIN = "https://your-frontend.pages.dev"
 *
 * 4.  wrangler deploy      → https://logimind-api.<your-subdomain>.workers.dev
 * 5.  Tables are created automatically on the first request. No SQL to run.
 *
 * ── API ───────────────────────────────────────────────────────────────
 *  GET  /api/health
 *  GET  /api/stores                    list saved locations
 *  GET  /api/stores/:name              full state (404 if never saved)
 *  PUT  /api/stores/:name              save full state (items + log + budget)
 *  GET  /api/barcode/:code?store=NAME  look up an item by barcode
 *  POST /api/sales    {store, barcode, qty}   barcode scan = sale  (stock -= qty)
 *  POST /api/receive  {store, barcode, qty}   barcode scan = factory delivery (stock += qty)
 *  DELETE /api/stores/:name            wipe a location
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS stores (
    name TEXT PRIMARY KEY,
    date INTEGER, total REAL, spent REAL, cap REAL, base REAL, nid INTEGER,
    rej TEXT DEFAULT '[]', qty TEXT DEFAULT '{}', pick TEXT DEFAULT '{}',
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
  `CREATE TABLE IF NOT EXISTS items (
    store TEXT NOT NULL, id INTEGER NOT NULL,
    name TEXT, cat TEXT, em TEXT, barcode TEXT,
    stock REAL, max REAL, base REAL, exp REAL, shelf REAL,
    sq REAL, cost REAL, price REAL, deal INTEGER DEFAULT 0, dp REAL,
    PRIMARY KEY (store, id))`,
  `CREATE INDEX IF NOT EXISTS idx_items_barcode ON items(store, barcode)`,
  `CREATE TABLE IF NOT EXISTS logs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    store TEXT NOT NULL, d INTEGER, m TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_logs_store ON logs(store, seq)`,
  `CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    store TEXT, item_id INTEGER, barcode TEXT,
    type TEXT, qty REAL, at TEXT DEFAULT CURRENT_TIMESTAMP)`,
];

let ready = false; // schema is created once per Worker isolate

const cors = (env) => ({
  "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
});

const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...cors(env) },
  });

const n = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const parse = (s, fb) => { try { return JSON.parse(s); } catch { return fb; } };

async function ensureSchema(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  ready = true;
}

/* ───────── store read / write ───────── */

async function loadStore(env, name) {
  const s = await env.DB.prepare("SELECT * FROM stores WHERE name = ?").bind(name).first();
  if (!s) return null;
  const items = (await env.DB.prepare("SELECT * FROM items WHERE store = ? ORDER BY id").bind(name).all()).results;
  const logs = (await env.DB.prepare("SELECT d, m FROM logs WHERE store = ? ORDER BY seq DESC LIMIT 60").bind(name).all()).results;
  return {
    name: s.name, date: s.date, total: s.total, spent: s.spent, cap: s.cap, base: s.base, nid: s.nid,
    rej: parse(s.rej, []), qty: parse(s.qty, {}), pick: parse(s.pick, {}),
    items: items.map((i) => ({
      id: i.id, name: i.name, cat: i.cat, em: i.em, barcode: i.barcode,
      stock: i.stock, max: i.max, base: i.base, exp: i.exp, shelf: i.shelf,
      sq: i.sq, cost: i.cost, price: i.price, deal: !!i.deal, dp: i.dp,
    })),
    log: logs, // newest first, same shape the frontend uses: {d, m}
  };
}

async function saveStore(env, name, b) {
  if (!b || !Array.isArray(b.items)) throw new Error("Body must include an items array");
  if (b.items.length > 500) throw new Error("Too many items (max 500)");

  const stmts = [
    env.DB.prepare(
      `INSERT INTO stores (name,date,total,spent,cap,base,nid,rej,qty,pick,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
       ON CONFLICT(name) DO UPDATE SET date=excluded.date,total=excluded.total,spent=excluded.spent,
         cap=excluded.cap,base=excluded.base,nid=excluded.nid,rej=excluded.rej,qty=excluded.qty,
         pick=excluded.pick,updated_at=CURRENT_TIMESTAMP`
    ).bind(name, n(b.date), n(b.total), n(b.spent), n(b.cap), n(b.base), n(b.nid, 20),
      JSON.stringify(b.rej || []), JSON.stringify(b.qty || {}), JSON.stringify(b.pick || {})),
    env.DB.prepare("DELETE FROM items WHERE store = ?").bind(name),
    env.DB.prepare("DELETE FROM logs WHERE store = ?").bind(name),
  ];

  for (const i of b.items) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO items (store,id,name,cat,em,barcode,stock,max,base,exp,shelf,sq,cost,price,deal,dp)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(name, n(i.id), String(i.name || "").slice(0, 120), String(i.cat || "General").slice(0, 60),
        i.em || "📦", i.barcode ? String(i.barcode).slice(0, 64) : null,
        n(i.stock), n(i.max, 1), n(i.base), n(i.exp, 99999), n(i.shelf, 99999),
        n(i.sq, 1), n(i.cost), n(i.price), i.deal ? 1 : 0, i.dp == null ? null : n(i.dp))
    );
  }

  // frontend log is newest-first; insert oldest-first so seq order matches time
  const log = (b.log || []).slice(0, 60).reverse();
  for (const e of log) {
    stmts.push(env.DB.prepare("INSERT INTO logs (store,d,m) VALUES (?,?,?)")
      .bind(name, n(e.d), String(e.m || "").slice(0, 500)));
  }
  await env.DB.batch(stmts); // runs atomically as one transaction
}

/* ───────── barcode endpoints ───────── */

async function findByBarcode(env, store, code) {
  return env.DB.prepare("SELECT * FROM items WHERE store = ? AND barcode = ?").bind(store, code).first();
}

async function moveStock(env, body, type) {
  const { store, barcode } = body || {};
  const q = Math.floor(n(body?.qty, 1));
  if (!store || !barcode || q < 1) return ["Provide store, barcode and qty >= 1", 400];
  const it = await findByBarcode(env, store, String(barcode));
  if (!it) return ["No item with that barcode in this store", 404];

  const delta = type === "sale" ? -q : q;
  if (it.stock + delta < 0) return [`Only ${it.stock} in stock`, 409];

  const msg = type === "sale"
    ? `🧾 Scanned sale: ${q} × ${it.name}`
    : `📥 Scanned delivery: ${q} × ${it.name} received from factory`;

  await env.DB.batch([
    env.DB.prepare("UPDATE items SET stock = stock + ? WHERE store = ? AND id = ?").bind(delta, store, it.id),
    env.DB.prepare("INSERT INTO transactions (store,item_id,barcode,type,qty) VALUES (?,?,?,?,?)")
      .bind(store, it.id, String(barcode), type, q),
    env.DB.prepare("INSERT INTO logs (store,d,m) VALUES (?,?,?)")
      .bind(store, (await env.DB.prepare("SELECT date FROM stores WHERE name=?").bind(store).first())?.date || Date.now(), msg),
  ]);
  return [{ ok: true, item: it.name, stock: it.stock + delta }, 200];
}

/* ───────── router ───────── */

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(env) });
    if (!env.DB) return json(env, { error: "D1 binding 'DB' missing — check wrangler.toml" }, 500);

    try {
      await ensureSchema(env);
      const url = new URL(request.url);
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent); // ["api", ...]
      const m = request.method;
      if (parts[0] !== "api") return json(env, { service: "LogiMind AI API", ok: true });

      if (parts[1] === "health") return json(env, { ok: true, time: new Date().toISOString() });

      if (parts[1] === "stores") {
        const name = parts[2];
        if (!name && m === "GET") {
          const r = await env.DB.prepare("SELECT name, updated_at FROM stores ORDER BY name").all();
          return json(env, r.results);
        }
        if (name && m === "GET") {
          const s = await loadStore(env, name);
          return s ? json(env, s) : json(env, { error: "Not found" }, 404);
        }
        if (name && m === "PUT") {
          await saveStore(env, name, await request.json());
          return json(env, { ok: true });
        }
        if (name && m === "DELETE") {
          await env.DB.batch([
            env.DB.prepare("DELETE FROM items WHERE store=?").bind(name),
            env.DB.prepare("DELETE FROM logs WHERE store=?").bind(name),
            env.DB.prepare("DELETE FROM transactions WHERE store=?").bind(name),
            env.DB.prepare("DELETE FROM stores WHERE name=?").bind(name),
          ]);
          return json(env, { ok: true });
        }
      }

      if (parts[1] === "barcode" && parts[2] && m === "GET") {
        const it = await findByBarcode(env, url.searchParams.get("store") || "", parts[2]);
        return it ? json(env, it) : json(env, { error: "Barcode not found" }, 404);
      }

      if (parts[1] === "sales" && m === "POST") {
        const [d, c] = await moveStock(env, await request.json(), "sale");
        return json(env, typeof d === "string" ? { error: d } : d, c);
      }
      if (parts[1] === "receive" && m === "POST") {
        const [d, c] = await moveStock(env, await request.json(), "receive");
        return json(env, typeof d === "string" ? { error: d } : d, c);
      }

      return json(env, { error: "Route not found" }, 404);
    } catch (e) {
      return json(env, { error: e.message || "Server error" }, 500);
    }
  },
};

/* ══════════════════════════════════════════════════════════════════════
   FRONTEND CONNECTION — paste at the END of the <script> in your HTML,
   replacing the last line (the `let th; ... sw(cur);` startup lines
   should stay, but put this block just BEFORE them).

const API = "https://logimind-api.YOUR-SUBDOMAIN.workers.dev";

// load from database (fall back to demo data the first time)
window.sw = async function (name) {
  cur = name;
  if (!stores[name]) {
    try {
      const r = await fetch(`${API}/api/stores/${encodeURIComponent(name)}`);
      if (r.ok) { const d = await r.json(); d.rej = new Set(d.rej); d.chat = []; stores[name] = d; }
    } catch (e) { toast("Offline — using local data", 1); }
    stores[name] = stores[name] || mk(name);
  }
  st = stores[name];
  render();
};

// auto-save to database 700 ms after every change
let saveTimer;
const _render = render;
render = function () {
  _render();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const body = JSON.stringify({ ...st, rej: [...st.rej], chat: undefined });
    fetch(`${API}/api/stores/${encodeURIComponent(st.name)}`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body,
    }).catch(() => {});
  }, 700);
};
   ══════════════════════════════════════════════════════════════════════ */
