import html from "./index.html";

const KEY = /^(m\/Q\d{1,3}\/(s|n|t)|t\/[0-9A-Z]{4,8}\/n|o\/Q\d{1,3}|sk\/[0-9A-Z]{4,8}|rk\/[0-9A-Z]{4,8}|h\/\d{4}|f\/\d{1,2}-\d{1,3}|meta\/sync)$/;
let ready = false;

/* ---------- Tự lấy điểm chính thức mỗi phút qua VEX Events API v2 ---------- */
const API = "https://events.vex.com/api/v2", EVENT = 64474, DIVISION = 1;
const OURS = {
  "8386A": [24, 40, 53, 93, 116, 134], "8386B": [14, 34, 69, 81, 109, 122], "8386C": [16, 38, 54, 91, 115, 127],
  "8386E": [19, 46, 61, 89, 104, 126], "62626V": [15, 42, 70, 88, 111, 129]
};

async function apiAll(env, path) {
  const out = [];
  for (let page = 1, last = 1; page <= last && page <= 10; page++) {
    const r = await fetch(`${API}${path}?per_page=250&page=${page}`, {
      headers: { Authorization: `Bearer ${env.VEX_TOKEN}`, Accept: "application/json" }
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    out.push(...j.data);
    last = j.meta?.last_page || 1;
  }
  return out;
}

export function parseVex(matches, skills) {
  const items = {};
  for (const m of matches) {
    if (/final/i.test(m.name || "")) continue;
    for (const a of m.alliances || [])
      for (const t of a.teams || [])
        if (OURS[t.team?.name]?.includes(m.matchnum) && a.score > 0) items[`o/Q${m.matchnum}`] = a.score;
  }
  const sk = {};
  for (const s of skills) {
    const code = s.team?.name;
    if (!OURS[code]) continue;
    const row = sk[code] ||= [0, 0, 0, 0, 0];
    const i = s.type === "driver" ? 0 : s.type === "programming" ? 2 : -1;
    if (i < 0) continue;
    row[i] = s.attempts; row[i + 1] = s.score;
  }
  for (const [code, row] of Object.entries(sk)) { row[4] = row[1] + row[3]; items[`sk/${code}`] = row; }
  return items;
}

const upsert = (env, k, v) => env.DB.prepare(
  "INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v WHERE v <> excluded.v"
).bind(k, JSON.stringify(v));

async function init(env) {
  if (ready) return;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
  ready = true;
}

async function syncVex(env) {
  if (!env.VEX_TOKEN) return;          // chưa đặt token thì bỏ qua
  await init(env);
  try {
    const items = parseVex(
      await apiAll(env, `/events/${EVENT}/divisions/${DIVISION}/matches`),
      await apiAll(env, `/events/${EVENT}/skills`));
    if (!Object.keys(items).length) throw new Error("API trả về rỗng");
    items["meta/sync"] = { at: Date.now(), src: "API tự động" };
    await env.DB.batch(Object.entries(items).map(([k, v]) => upsert(env, k, v)));
  } catch (e) {
    const old = await env.DB.prepare("SELECT v FROM kv WHERE k = 'meta/sync'").first();
    const prev = old ? JSON.parse(old.v) : { at: 0, src: "API tự động" };
    await upsert(env, "meta/sync", { ...prev, err: String(e.message).slice(0, 80) }).run();
  }
}

function valid(k, v) {
  if (!KEY.test(k)) return false;
  if (v === null) return true;
  if (k.startsWith("o/")) return Number.isFinite(v) && v >= 0;
  if (k.startsWith("sk/")) return Array.isArray(v) && v.length === 5 && v.every(n => Number.isFinite(n) && n >= 0);
  if (k.startsWith("rk/")) return Array.isArray(v) && v.length === 5 && v.every(n => Number.isFinite(n) && n >= 0);
  if (k.startsWith("h/")) return Array.isArray(v) && v.length === 10 && v.every(n => Number.isFinite(n) && n >= 0);
  if (k.startsWith("f/")) return Array.isArray(v) && v.length === 6 && v.slice(0, 4).every(x => typeof x === "string" && x.length <= 40)
    && Number.isFinite(v[4]) && v[4] >= 0 && v[4] <= 1000 && typeof v[5] === "string" && /^(([01]\d|2[0-3]):[0-5]\d)?$/.test(v[5]);
  if (k === "meta/sync") return typeof v === "object" && Number.isFinite(v.at) && typeof v.src === "string" && v.src.length < 40;
  if (k.endsWith("/s")) return Number.isFinite(v) && v >= 0;
  if (k.endsWith("/t")) return typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  return typeof v === "string" && v.length <= 4000;
}
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async scheduled(event, env, ctx) { ctx.waitUntil(syncVex(env)); },

  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/" || pathname === "/index.html")
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
    if (pathname !== "/api/data") return new Response("Not found", { status: 404 });

    await init(env);

    if (request.method === "GET") {
      const { results } = await env.DB.prepare("SELECT k, v FROM kv").all();
      return json({ items: Object.fromEntries(results.map(r => [r.k, JSON.parse(r.v)])), locked: !!env.EDIT_PIN });
    }

    if (request.method === "PATCH") {
      // Có đặt EDIT_PIN thì chỉ người nhập đúng PIN mới ghi được
      if (env.EDIT_PIN && request.headers.get("X-Pin") !== encodeURIComponent(env.EDIT_PIN))
        return json({ error: "pin" }, 401);
      let body;
      try { body = await request.json(); } catch { return json({ error: "json" }, 400); }
      const entries = Object.entries(body || {});
      if (entries.length > 200 || !entries.every(([k, v]) => valid(k, v))) return json({ error: "data" }, 400);
      if (entries.length) await env.DB.batch(entries.map(([k, v]) => v === null
        ? env.DB.prepare("DELETE FROM kv WHERE k = ?").bind(k)
        : env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, JSON.stringify(v))));
      return json({ ok: true });
    }
    return new Response("Method not allowed", { status: 405 });
  }
};
