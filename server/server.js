// SmartTube-Windows-Render — واسطه روی Render
// کار این سرور: برنامه ویندوزی فقط به همین سرور وصل می‌شود؛
// سرور جستجو و اطلاعات ویدیو را از چند اینستنس عمومی Piped/Invidious می‌گیرد.
// استریم ویدیو مستقیم از پروکسی همان اینستنس پخش می‌شود تا پهنای‌باند Render رایگان تمام نشود.
// بدون هیچ وابستگی (فقط Node >= 18)

const http = require("http");

const PORT = process.env.PORT || 3000;

const PIPED_INSTANCES = (process.env.PIPED_INSTANCES ||
  "https://api.piped.private.coffee,https://pipedapi.kavin.rocks,https://pipedapi.reallyaweso.me,https://pipedapi.adminforge.de"
).split(",").map((s) => s.trim()).filter(Boolean);

const INVIDIOUS_INSTANCES = (process.env.INVIDIOUS_INSTANCES ||
  "https://yt.chocolatemoo53.com,https://inv.nadeko.net"
).split(",").map((s) => s.trim()).filter(Boolean);

const TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 9000);
const cache = new Map(); // key -> {at, data}
const CACHE_TTL = 5 * 60 * 1000;

function cached(key) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.data;
  return null;
}
function store(key, data) {
  cache.set(key, { at: Date.now(), data });
  if (cache.size > 300) cache.delete(cache.keys().next().value);
}

async function fetchJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (SmartTubeWindowsRender/1.0)",
        Accept: "application/json",
      },
      redirect: "follow",
    });
    const text = await res.text();
    if (!res.ok) throw new Error("HTTP " + res.status);
    return JSON.parse(text);
  } finally {
    clearTimeout(t);
  }
}

function videoIdFromUrl(u) {
  if (!u) return null;
  const m = String(u).match(/[?&]v=([A-Za-z0-9_-]{11})/) || String(u).match(/([A-Za-z0-9_-]{11})/);
  return m ? m[1] : null;
}

function normalizePipedItem(it) {
  const id = videoIdFromUrl(it.url);
  if (!id || it.type !== "stream") return null;
  return {
    id,
    title: it.title || "",
    thumbnail: it.thumbnail || "",
    uploader: it.uploaderName || "",
    views: it.views ?? null,
    uploaded: it.uploadedDate || "",
    duration: it.duration ?? null, // ثانیه
  };
}

function normalizeInvidiousItem(it) {
  if (!it.videoId) return null;
  let thumb = it.thumbnail || "";
  if (thumb && typeof thumb === "object") thumb = thumb.url || "";
  return {
    id: it.videoId,
    title: it.title || "",
    thumbnail: thumb,
    uploader: it.author || "",
    views: it.viewCount ?? null,
    uploaded: it.publishedText || "",
    duration: it.lengthSeconds ?? null,
  };
}

async function searchVideos(q) {
  const key = "search:" + q.toLowerCase();
  const hit = cached(key);
  if (hit) return hit;

  const errors = [];

  for (const base of PIPED_INSTANCES) {
    try {
      const data = await fetchJson(`${base}/search?q=${encodeURIComponent(q)}&filter=videos`);
      const items = (data.items || []).map(normalizePipedItem).filter(Boolean);
      if (items.length) {
        const out = { source: "piped", instance: base, items };
        store(key, out);
        return out;
      }
      errors.push(base + ": empty");
    } catch (e) {
      errors.push(base + ": " + e.message);
    }
  }

  for (const base of INVIDIOUS_INSTANCES) {
    try {
      const data = await fetchJson(`${base}/api/v1/search?q=${encodeURIComponent(q)}&type=video`);
      const arr = Array.isArray(data) ? data : data.searchResults || [];
      const items = arr.map(normalizeInvidiousItem).filter(Boolean);
      if (items.length) {
        const out = { source: "invidious", instance: base, items };
        store(key, out);
        return out;
      }
      errors.push(base + ": empty");
    } catch (e) {
      errors.push(base + ": " + e.message);
    }
  }

  const err = new Error("همه سرورهای واسطه خطا دادند. یوتیوب گاهی آی‌پی سرورها را موقت بلاک می‌کند؛ چند دقیقه دیگر دوباره تلاش کن.");
  err.upstream = errors;
  throw err;
}

function qualityScore(q) {
  const m = String(q || "").match(/(\d{3,4})p/);
  return m ? parseInt(m[1], 10) : 0;
}

async function getVideoPiped(base, id) {
  const d = await fetchJson(`${base}/streams/${id}`);
  if (!d || d.error) throw new Error((d && d.message) || "stream error");

  const candidates = (d.videoStreams || []).filter(
    (s) => s.url && s.mimeType && s.mimeType.includes("mp4") && String(s.format || "").toUpperCase() !== "HLS"
  );
  candidates.sort((a, b) => qualityScore(b.quality) - qualityScore(a.quality));
  // ترجیح ۷۲۰ و پایین‌تر (حجم کمتر)، وگرنه بالاترین موجود
  const chosen =
    candidates.find((s) => qualityScore(s.quality) <= 720) || candidates[0];
  if (!chosen) throw new Error("no playable mp4 stream");

  return {
    id,
    title: d.title || "",
    thumbnail: d.thumbnailUrl || "",
    uploader: d.uploader || "",
    views: d.views ?? null,
    likes: d.likes ?? null,
    duration: d.duration ?? null,
    streamUrl: chosen.url,
    quality: chosen.quality || "",
    source: "piped",
    instance: base,
  };
}

async function getVideoInvidious(base, id) {
  const d = await fetchJson(`${base}/api/v1/videos/${id}`);
  const formats = (d.formatStreams || []).filter((s) => s.url && (s.mimeType || "").includes("mp4"));
  if (!formats.length) throw new Error("no muxed format");
  formats.sort((a, b) => qualityScore(b.qualityLabel) - qualityScore(a.qualityLabel));
  const chosen = formats.find((s) => qualityScore(s.qualityLabel) <= 720) || formats[0];
  const origin = base.replace(/\/$/, "");
  // local=true یعنی خود اینستنس استریم را پروکسی می‌کند (برای عبور از فیلتر لازم است)
  const streamUrl = `${origin}/latest_version?id=${id}&itag=${chosen.itag}&local=true`;
  return {
    id,
    title: d.title || "",
    thumbnail: typeof d.thumbnail === "string" ? d.thumbnail : (d.thumbnail && d.thumbnail.url) || "",
    uploader: d.author || "",
    views: d.viewCount ?? null,
    likes: d.likeCount ?? null,
    duration: d.lengthSeconds ?? null,
    streamUrl,
    quality: chosen.qualityLabel || "",
    source: "invidious",
    instance: base,
  };
}

async function getVideo(id) {
  const key = "video:" + id;
  const hit = cached(key);
  if (hit) return hit;

  const errors = [];
  for (const base of PIPED_INSTANCES) {
    try {
      const out = await getVideoPiped(base, id);
      store(key, out);
      return out;
    } catch (e) {
      errors.push(base + ": " + e.message);
    }
  }
  for (const base of INVIDIOUS_INSTANCES) {
    try {
      const out = await getVideoInvidious(base, id);
      store(key, out);
      return out;
    } catch (e) {
      errors.push(base + ": " + e.message);
    }
  }
  const err = new Error("ویدیو از هیچ سرور واسطه‌ای گرفته نشد؛ احتمالاً یوتیوب آی‌پی سرور را موقت بلاک کرده. دوباره تلاش کن یا یک ویدیوی دیگر را امتحان کن.");
  err.upstream = errors;
  throw err;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "*",
      });
      return res.end();
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      return sendJson(res, 200, { ok: true, service: "smarttube-windows-render", piped: PIPED_INSTANCES, invidious: INVIDIOUS_INSTANCES });
    }

    if (url.pathname === "/api/search") {
      const q = (url.searchParams.get("q") || "").trim();
      if (!q) return sendJson(res, 400, { error: "پارامتر q لازم است" });
      const out = await searchVideos(q);
      return sendJson(res, 200, out);
    }

    const vm = url.pathname.match(/^\/api\/video\/([A-Za-z0-9_-]{11})$/);
    if (vm) {
      const out = await getVideo(vm[1]);
      return sendJson(res, 200, out);
    }

    return sendJson(res, 404, { error: "not found" });
  } catch (e) {
    return sendJson(res, 502, { error: e.message, upstream: e.upstream || [] });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("SmartTubeWindowsRender listening on port", PORT);
});
