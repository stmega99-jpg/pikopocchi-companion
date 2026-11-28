import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createBrain, SPEAKERS, turnText } from "./lib/brain.mjs";
import { openMemory } from "./lib/memory.mjs";

const here = import.meta.dirname;
// 鍵は .env から読む。先に読んだ値が勝つので、このフォルダの .env がキット側より優先。
// （起動の引数で読むと Node 22.9 以上が要る。古い Mac の Node 20 でも動くようにここで読む）
for (const f of [join(here, ".env"), join(here, "..", "perxona-connect-kit", "samples", "express", ".env")]) {
  if (existsSync(f)) process.loadEnvFile(f);
}
const env = process.env;
const PORT = Number(env.COMPANION_PORT || 8090);
const companion = JSON.parse(readFileSync(join(here, "companion.json"), "utf8"));
for (const k of ["PERXONA_API_BASE_URL", "PERXONA_CONNECT_PUBLISHABLE_KEY"]) {
  if (!env[k]) {
    console.error(`${k} がありません。.env を確認してください。`);
    process.exit(1);
  }
}

const brain = createBrain(env, companion);
// Vercel では書けるのは /tmp だけ（記憶はその場限りになる）
const onVercel = Boolean(env.VERCEL);
const memory = openMemory(env.COMPANION_MEMORY || (onVercel ? "/tmp/memory.json" : join(here, "data", "memory.json")));
const ttsReady = Boolean(env.ELEVENLABS_API_KEY && env.ELEVENLABS_VOICE_ID);
const TYPES = { "index.html": "text/html", "app.js": "text/javascript", "style.css": "text/css" };
let busy = false;

const fail = (status, message) => Object.assign(new Error(message), { status });
const json = (res, status, data) => {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(data));
};
async function body(req) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw fail(415, "JSON only");
  let raw = "";
  req.setEncoding("utf8");
  for await (const c of req) if ((raw += c).length > 20000) throw fail(413, "too large");
  try {
    return JSON.parse(raw);
  } catch {
    throw fail(400, "bad JSON");
  }
}
const textOf = (v) => {
  const t = typeof v === "string" ? v.trim() : "";
  if (!t || t.length > 1500) throw fail(400, "text is empty or too long");
  return t;
};

/**
 * YouTube でペット動画がどれだけ見られているか。数は YouTube が返したものをそのまま返す（頭に作らせない）。
 * 検索 1 回で無料枠を 100 使うので、10 分は前の答えを使い回す。
 */
let petCache = null;
async function petStats(query = "pets") {
  const yt = async (path, params) => {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams({ ...params, key: env.YOUTUBE_API_KEY })}`, {
      signal: AbortSignal.timeout(10000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw fail(502, `YouTube HTTP ${r.status} ${j.error?.errors?.[0]?.reason ?? ""}`.trim());
    return j;
  };
  const found = await yt("search", { part: "id", q: query, type: "video", order: "viewCount", maxResults: "5" });
  const ids = (found.items ?? []).map((i) => i.id?.videoId).filter(Boolean);
  const stats = ids.length ? await yt("videos", { part: "statistics", id: ids.join(",") }) : { items: [] };
  const views = (stats.items ?? []).map((v) => Number(v.statistics?.viewCount ?? 0));
  return { query, results: found.pageInfo?.totalResults ?? 0, top: views.length, topViews: views.reduce((a, b) => a + b, 0) };
}

const routes = {
  "GET /api/pets": async (req, res) => {
    if (!env.YOUTUBE_API_KEY) throw fail(501, "YouTube is not configured");
    if (!petCache || Date.now() - petCache.at > 10 * 60_000) petCache = { at: Date.now(), data: await petStats() };
    json(res, 200, petCache.data);
  },
  "GET /api/config": (req, res) =>
    json(res, 200, {
      ...companion,
      // YouTube の鍵がない時は、押すと失敗するボタンを台本に出さない
      script: (companion.script ?? []).filter((l) => l.who !== "stats" || env.YOUTUBE_API_KEY),
      persona: undefined,
      brain: brain.mode,
      elevenlabs: ttsReady,
      presenterUrl: env.PRESENTER_URL || "https://cdn.perxona.ai/asia/prod/connect/latest/widget/entry/presenter.js",
      connectKey: env.PERXONA_CONNECT_PUBLISHABLE_KEY,
    }),
  "GET /api/memory": (req, res) => json(res, 200, { facts: memory.facts() }),
  "POST /api/forget": async (req, res) => {
    memory.forget((await body(req)).id);
    json(res, 200, { facts: memory.facts() });
  },
  "POST /api/reset": async (req, res) => {
    await body(req);
    memory.reset();
    json(res, 200, { facts: [] });
  },
  "POST /api/chat": async (req, res) => {
    const input = await body(req);
    const text = textOf(input.text);
    const speaker = input.speaker ?? "me";
    if (!SPEAKERS.includes(speaker)) throw fail(400, "speaker is me or judge");
    if (busy) throw fail(409, "still answering");
    busy = true;
    try {
      const said = turnText.user(speaker, text);
      const out = await brain.ask(
        [...memory.turns(), { role: "user", text: said }],
        memory.facts().map((f) => f.text),
        speaker,
      );
      memory.commit(said, turnText.assistant(speaker, out), out.remember);
      json(res, 200, { ...out, facts: memory.facts() });
    } finally {
      busy = false;
    }
  },
  "POST /api/tts": async (req, res) => {
    const text = textOf((await body(req)).text);
    if (!ttsReady) throw fail(501, "ElevenLabs is not configured");
    const base = env.ELEVENLABS_API_BASE || "https://api.elevenlabs.io";
    const r = await fetch(
      `${base}/v1/text-to-speech/${encodeURIComponent(env.ELEVENLABS_VOICE_ID)}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "xi-api-key": env.ELEVENLABS_API_KEY },
        body: JSON.stringify({ text, model_id: env.ELEVENLABS_MODEL || "eleven_flash_v2_5" }),
        signal: AbortSignal.timeout(20000),
      },
    );
    if (!r.ok) {
      console.error("ElevenLabs", r.status, (await r.text()).slice(0, 200));
      throw fail(502, `ElevenLabs HTTP ${r.status}`);
    }
    const audio = Buffer.from(await r.arrayBuffer());
    res.writeHead(200, { "Content-Type": r.headers.get("content-type") || "audio/mpeg" });
    res.end(audio);
  },
};

/** 1 つの要求をさばく。手元では下の createServer から、Vercel では api/index.mjs から呼ばれる。 */
export async function handler(req, res) {
  try {
    // 手元ではこのPCの中からだけ使う。Vercel では公開の URL で受ける。どちらも、よそのページからの呼び出しは断る。
    const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
    if (!onVercel && !hosts.includes(req.headers.host)) throw fail(403, "local only");
    const origin = req.headers.origin;
    const own = [req.headers.host, req.headers["x-forwarded-host"]].filter(Boolean).flatMap((h) => [`http://${h}`, `https://${h}`]);
    if (origin && !own.includes(origin)) throw fail(403, "same origin only");
    const url = new URL(req.url, "http://x");
    // Vercel の書き換え（vercel.json）で元の道が __p に入ってくる場合がある
    const path = url.searchParams.has("__p") ? `/${url.searchParams.get("__p")}` : url.pathname;
    const route = routes[`${req.method} ${path}`];
    if (route) return await route(req, res);
    // 用意した音（犬の声など）。pet/ の中の mp3 だけを返す
    const pet = /^\/pet\/([a-z0-9_-]+\.mp3)$/.exec(path);
    if (req.method === "GET" && pet) {
      const audio = await readFile(join(here, "pet", pet[1])).catch(() => null);
      if (!audio) throw fail(404, "not found");
      res.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
      return res.end(audio);
    }
    const file = path === "/" ? "index.html" : path.slice(1);
    if (req.method !== "GET" || !Object.hasOwn(TYPES, file)) throw fail(404, "not found");
    const data = await readFile(join(here, "public", file));
    res.writeHead(200, { "Content-Type": `${TYPES[file]}; charset=utf-8`, "Cache-Control": "no-store" });
    res.end(data);
  } catch (err) {
    if (!err.status || err.status >= 500) console.error(err.message);
    if (res.headersSent) res.end();
    else json(res, err.status || 502, { error: err.message, code: err.code });
  }
}

if (!onVercel)
  createServer(handler).listen(PORT, "127.0.0.1", () => {
    console.log(`http://localhost:${PORT}  頭脳=${brain.mode}  声=${ttsReady ? "ElevenLabs" : "Perxona"}`);
    showCredit();
  });

/** アバターに話させるたびに Perxona のクレジットが減る。起動時に残りを出す（約10分遅れの値）。 */
async function showCredit() {
  if (!env.PERXONA_CONNECT_SECRET_KEY) return;
  try {
    const r = await fetch(`${env.PERXONA_API_BASE_URL}/api/v1/connect/credit`, {
      headers: { "X-Connect-Key": env.PERXONA_CONNECT_SECRET_KEY },
      signal: AbortSignal.timeout(10000),
    });
    const c = await r.json();
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    console.log(`Perxona クレジット 残り ${c.remaining_credit_points} / ${c.total_credit_points}`);
  } catch (e) {
    console.log(`Perxona クレジットを確かめられませんでした（${e.message}）`);
  }
}
