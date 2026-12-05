import html from "./index.html";

const KEY = /^(m\/Q\d{1,3}\/(s|n|t)|t\/[0-9A-Z]{4,8}\/n)$/;
let ready = false;

function valid(k, v) {
  if (!KEY.test(k)) return false;
  if (v === null) return true;
  if (k.endsWith("/s")) return Number.isFinite(v) && v >= 0;
  if (k.endsWith("/t")) return typeof v === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  return typeof v === "string" && v.length <= 4000;
}
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/" || pathname === "/index.html")
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" } });
    if (pathname !== "/api/data") return new Response("Not found", { status: 404 });

    if (!ready) {
      await env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)").run();
      ready = true;
    }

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
