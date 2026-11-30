/* ===== LogiMind frontend patch =====
   1) Paste the "API LAYER" block right after:  const stores={};let cur=...
   2) REPLACE your existing  function sw(n){...}  with the one below.
   3) In render(), add  save();  as the LAST statement:
        function render(){ ...; rF(); save(); }
*/

/* ---------- API LAYER ---------- */
const API = "https://logimind-api.YOUR-SUBDOMAIN.workers.dev"; // <- your workers.dev URL
const API_KEY = ""; // optional: must match the Worker secret API_KEY if you set one
const H = () => ({ "Content-Type": "application/json", ...(API_KEY ? { "X-API-Key": API_KEY } : {}) });

async function load(name) {
  try {
    const r = await fetch(`${API}/api/stores/${encodeURIComponent(name)}`, { headers: H() });
    if (!r.ok) return null; // 404 = first run, fall back to demo seed data
    return await r.json();
  } catch (e) { return null; }
}

let saveTimer, lastSaved = "";
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const payload = {
      total: st.total, spent: st.spent, cap: st.cap, base: st.base, date: st.date, nid: st.nid,
      items: st.items.map(({ id, name, cat, em, stock, max, base, exp, shelf, sq, cost, price, deal, dp }) =>
        ({ id, name, cat, em, stock, max, base, exp, shelf, sq, cost, price, deal, dp })),
      log: st.log.slice(0, 100),
    };
    const body = JSON.stringify(payload);
    const key = cur + body;
    if (key === lastSaved) return; // nothing changed
    try {
      const r = await fetch(`${API}/api/stores/${encodeURIComponent(cur)}`, { method: "PUT", headers: H(), body });
      if (r.ok) lastSaved = key; else toast("⚠️ Cloud save failed", 1);
    } catch (e) { toast("⚠️ Offline — changes not saved to cloud", 1); }
  }, 600);
}

/* ---------- REPLACEMENT for sw() ---------- */
async function sw(n) {
  cur = n;
  if (!stores[n]) {
    const d = await load(n);
    stores[n] = d
      ? { ...d, name: n, rej: new Set(), qty: {}, pick: {}, chat: [] }
      : mk(n); // no data in DB yet -> demo seed, saved on first render()
  }
  st = stores[n];
  render();
}
