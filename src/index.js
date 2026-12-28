/**
 * Muzo -> BitChord HTTP Addon (Cloudflare Worker)
 *
 * Implements BitChord's HTTP JSON addon protocol:
 *   GET /{ADDON_SECRET}/manifest.json
 *   GET /{ADDON_SECRET}/search?q=...&title=...&artist=...&quality=auto|lossless|m4a
 *   GET /{ADDON_SECRET}/stream/{id}?quality=auto|lossless|m4a
 *   GET|HEAD /{ADDON_SECRET}/audio/{flac|m4a}/{id}[.flac|.m4a]
 *   GET /{ADDON_SECRET}/health
 *
 * Required Cloudflare Worker secrets (set via `wrangler secret put`):
 *   - MUZO_API_KEY   : Your Muzo Data API key from https://data.kouzu.in
 *   - ADDON_SECRET   : Random secret path segment protecting your addon URL
 *
 * Optional environment variables (in wrangler.toml [vars] or dashboard):
 *   - MUZO_API_BASE      : Defaults to "https://data.kouzu.in"
 *   - MUZO_CDN_INSTANCES : Comma-separated CDN worker base URLs for failover
 */

const DEFAULT_MUZO_API_BASE = "https://data.kouzu.in";
const DEFAULT_CDN_INSTANCES = [
  "https://broken-sunset-356a.veltrix620.workers.dev",
  "https://calm-bread-1e03.muzom4andlossless.workers.dev",
  "https://odd-frog-5512.antig9469.workers.dev",
];

const TRACK_ID_RE = /^[A-Za-z0-9_-]{6,32}$/;
const PROBE_TIMEOUT_MS = 6_000;
const API_TIMEOUT_MS = 10_000;
const CDN_CACHE_TTL_MS = 10 * 60 * 1000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "Range, If-Range, Content-Type, Accept",
  "Access-Control-Expose-Headers": "Content-Length, Content-Range, Accept-Ranges, Content-Type",
};

// Per-isolate cache of CDN base URLs refreshed from /api/v1/stream if defaults fail.
let discoveredCdns = { urls: null, expiresAt: 0 };

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const secret = (env.ADDON_SECRET || "").trim();
    const apiKey = (env.MUZO_API_KEY || "").trim();
    if (!secret || !apiKey) {
      return jsonResponse(
        { error: "Worker misconfigured: set MUZO_API_KEY and ADDON_SECRET secrets." },
        500,
      );
    }

    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

    // Require /{ADDON_SECRET}/... as the first path segment (constant-time compare).
    if (segments.length === 0 || !timingSafeEqual(segments[0], secret)) {
      return jsonResponse({ error: "Not found" }, 404);
    }

    const route = segments.slice(1);
    const apiBase = normalizeBase(env.MUZO_API_BASE || DEFAULT_MUZO_API_BASE);
    const configuredCdns = parseCdnList(env.MUZO_CDN_INSTANCES);

    try {
      // GET /{secret}/manifest.json (or root /{secret}/)
      if (route.length === 0 || (route.length === 1 && route[0] === "manifest.json")) {
        return jsonResponse(buildManifest(), 200, { "Cache-Control": "public, max-age=300" });
      }

      // GET /{secret}/health
      if (route.length === 1 && route[0] === "health") {
        return jsonResponse({
          ok: true,
          addon: "muzo-bitchord",
          cdnCount: getCdnList(configuredCdns).length,
        });
      }

      // GET /{secret}/search?q=...&title=...&artist=...&quality=...
      if (route.length === 1 && route[0] === "search") {
        return await handleSearch(url, apiBase, apiKey);
      }

      // GET /{secret}/stream/{id}?quality=...
      if (route.length === 2 && route[0] === "stream") {
        const trackId = decodeURIComponent(route[1]);
        if (!TRACK_ID_RE.test(trackId)) {
          return jsonResponse({ error: "Invalid track id" }, 400);
        }
        return await handleStreamLookup(url, secret, trackId, apiBase, apiKey, configuredCdns);
      }

      // GET|HEAD /{secret}/audio/{flac|m4a}/{id}[.flac|.m4a]
      if (route.length === 3 && route[0] === "audio") {
        const tier = route[1].toLowerCase();
        if (tier !== "flac" && tier !== "m4a") {
          return jsonResponse({ error: "Invalid audio tier" }, 400);
        }
        const rawId = decodeURIComponent(route[2]).replace(/\.(flac|m4a)$/i, "");
        if (!TRACK_ID_RE.test(rawId)) {
          return jsonResponse({ error: "Invalid track id" }, 400);
        }
        return await handleAudioProxy(request, tier, rawId, apiBase, apiKey, configuredCdns);
      }

      return jsonResponse({ error: "Not found" }, 404);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal error";
      return jsonResponse({ error: message }, 502);
    }
  },
};

function buildManifest() {
  return {
    id: "in.kouzu.muzo.bitchord",
    name: "Muzo Lossless",
    version: "1.0.0",
    resources: ["search", "stream"],
    allowDownloads: 1,
    settings: [
      {
        key: "quality",
        type: "select",
        label: "Audio Quality",
        default: "auto",
        options: [
          { value: "auto", label: "Lossless FLAC (fallback to M4A)" },
          { value: "lossless", label: "Lossless FLAC only" },
          { value: "m4a", label: "M4A / AAC" },
        ],
      },
    ],
  };
}

async function handleSearch(url, apiBase, apiKey) {
  const q = (url.searchParams.get("q") || "").trim();
  const title = (url.searchParams.get("title") || "").trim();
  const artist = (url.searchParams.get("artist") || "").trim();
  const quality = normalizeQuality(url.searchParams.get("quality"));

  const query = q || [title, artist].filter(Boolean).join(" ").trim();
  if (!query) {
    return jsonResponse({ tracks: [] });
  }

  const searchUrl = new URL(`${apiBase}/api/v1/ytm/search`);
  searchUrl.searchParams.set("q", query);
  searchUrl.searchParams.set("filter", "songs");
  searchUrl.searchParams.set("limit", "15");

  const res = await fetchWithTimeout(searchUrl.toString(), {
    headers: {
      "X-API-Key": apiKey,
      Accept: "application/json",
    },
  }, API_TIMEOUT_MS);

  if (res.status === 429) {
    const retryAfter = res.headers.get("Retry-After");
    return jsonResponse(
      { error: "Muzo API rate limited" },
      429,
      retryAfter ? { "Retry-After": retryAfter } : undefined,
    );
  }
  if (!res.ok) {
    return jsonResponse({ error: `Muzo search failed (HTTP ${res.status})` }, res.status >= 500 ? 502 : res.status);
  }

  const data = await res.json();
  const rawItems = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(data?.tracks)
      ? data.tracks
      : Array.isArray(data?.results)
        ? data.results
        : [];

  const tracks = [];
  for (const item of rawItems) {
    const mapped = mapSearchItem(item, quality);
    if (mapped) tracks.push(mapped);
  }

  return jsonResponse(
    { tracks },
    200,
    { "Cache-Control": "private, max-age=120" },
  );
}

function mapSearchItem(item, quality) {
  if (!item || typeof item !== "object") return null;

  const itemType = String(item.type || "").toLowerCase();
  if (itemType && itemType !== "song" && itemType !== "video" && itemType !== "track") {
    return null;
  }

  const id = String(item.videoId || item.id || "").trim();
  const title = String(item.title || item.name || "").trim();
  if (!id || !title || !TRACK_ID_RE.test(id)) return null;

  const artist = Array.isArray(item.artists)
    ? item.artists
        .map((a) => (typeof a === "string" ? a : a?.name || ""))
        .map((s) => s.trim())
        .filter(Boolean)
        .join(", ")
    : String(item.artist || "").trim();

  const album =
    typeof item.album === "string"
      ? item.album.trim()
      : String(item.album?.name || item.album?.title || "").trim();

  const duration = parseDurationSeconds(
    item.durationSeconds ?? item.duration_seconds ?? item.durationSec ?? item.duration ?? item.length,
  );

  const artworkURL = pickBestThumbnail(item.thumbnails || item.thumbnail || item.artwork || item.artworkURL);

  const isM4a = quality === "m4a";
  return {
    id,
    title,
    artist,
    album,
    ...(duration != null ? { duration } : {}),
    ...(artworkURL ? { artworkURL } : {}),
    format: isM4a ? "m4a" : "flac",
    audioQuality: isM4a ? "HIGH" : "LOSSLESS",
  };
}

async function handleStreamLookup(url, secret, trackId, apiBase, apiKey, configuredCdns) {
  const quality = normalizeQuality(url.searchParams.get("quality"));
  const tiers =
    quality === "m4a"
      ? ["m4a"]
      : quality === "lossless"
        ? ["flac"]
        : ["flac", "m4a"];

  let chosenTier = null;

  for (const tier of tiers) {
    const ok = await probeTrackTier(tier, trackId, apiBase, apiKey, configuredCdns);
    if (ok) {
      chosenTier = tier;
      break;
    }
  }

  if (!chosenTier) {
    return jsonResponse({ error: "Track unavailable on Muzo CDN" }, 404);
  }

  const audioUrl = `${url.origin}/${encodeURIComponent(secret)}/audio/${chosenTier}/${encodeURIComponent(trackId)}.${chosenTier}`;

  if (chosenTier === "flac") {
    return jsonResponse(
      {
        url: audioUrl,
        format: "flac",
        quality: "Lossless FLAC",
        codec: "flac",
        container: "flac",
        mimeType: "audio/flac",
        manifest: "none",
        encrypted: false,
      },
      200,
      { "Cache-Control": "private, max-age=120" },
    );
  }

  return jsonResponse(
    {
      url: audioUrl,
      format: "m4a",
      quality: "M4A / AAC",
      codec: "aac",
      container: "mp4",
      mimeType: "audio/mp4",
      manifest: "none",
      encrypted: false,
    },
    200,
    { "Cache-Control": "private, max-age=120" },
  );
}

async function probeTrackTier(tier, trackId, apiBase, apiKey, configuredCdns) {
  const cdns = getCdnList(configuredCdns);
  const found = await probeAcrossCdns(cdns, tier, trackId, apiKey);
  if (found) return true;

  // If all known CDN instances failed, query /api/v1/stream once to discover updated URLs/CDNs.
  const meta = await fetchStreamMeta(apiBase, apiKey, trackId);
  if (!meta) return false;

  const refreshedCdns = Array.isArray(meta.cdnInstances)
    ? meta.cdnInstances.map(normalizeBase).filter(Boolean)
    : [];
  if (refreshedCdns.length > 0) {
    discoveredCdns = { urls: refreshedCdns, expiresAt: Date.now() + CDN_CACHE_TTL_MS };
  }

  const directUrl = tier === "flac" ? meta.losslessUrl : meta.m4aUrl;
  const extraUrls = [];
  if (typeof directUrl === "string" && isAllowedCdnUrl(directUrl)) {
    extraUrls.push(directUrl);
  }
  for (const base of refreshedCdns) {
    const candidate = buildCdnUrl(base, tier, trackId);
    if (!extraUrls.includes(candidate) && isAllowedCdnUrl(candidate)) {
      extraUrls.push(candidate);
    }
  }

  for (const candidate of extraUrls) {
    if (await probeSingleUrl(candidate, apiKey)) {
      return true;
    }
  }
  return false;
}

async function probeAcrossCdns(cdns, tier, trackId, apiKey) {
  for (const base of cdns) {
    const targetUrl = buildCdnUrl(base, tier, trackId);
    if (await probeSingleUrl(targetUrl, apiKey)) {
      return true;
    }
  }
  return false;
}

async function probeSingleUrl(targetUrl, apiKey) {
  try {
    const res = await fetchWithTimeout(
      targetUrl,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Range: "bytes=0-0",
        },
      },
      PROBE_TIMEOUT_MS,
    );
    // Cancel body immediately so we don't buffer anything.
    res.body?.cancel?.().catch(() => {});
    if (!res.ok && res.status !== 206) return false;
    const ct = (res.headers.get("Content-Type") || "").toLowerCase();
    // Reject obvious JSON/HTML error pages disguised as 200.
    if (ct.includes("application/json") || ct.includes("text/html")) return false;
    return true;
  } catch {
    return false;
  }
}

async function handleAudioProxy(request, tier, trackId, apiBase, apiKey, configuredCdns) {
  const isHead = request.method === "HEAD";
  const rangeHeader = request.headers.get("Range");
  const ifRangeHeader = request.headers.get("If-Range");

  const forwardHeaders = {
    Authorization: `Bearer ${apiKey}`,
  };
  if (rangeHeader) forwardHeaders.Range = rangeHeader;
  if (ifRangeHeader) forwardHeaders["If-Range"] = ifRangeHeader;

  const cdns = getCdnList(configuredCdns);
  const attempted = new Set();

  let upstream = await fetchFirstWorkingCdn(cdns, tier, trackId, isHead, forwardHeaders, attempted);

  // Fallback: discover updated CDN base URLs from /api/v1/stream if all known CDNs failed.
  if (!upstream) {
    const meta = await fetchStreamMeta(apiBase, apiKey, trackId);
    const refreshedCdns = Array.isArray(meta?.cdnInstances)
      ? meta.cdnInstances.map(normalizeBase).filter(Boolean)
      : [];
    if (refreshedCdns.length > 0) {
      discoveredCdns = { urls: refreshedCdns, expiresAt: Date.now() + CDN_CACHE_TTL_MS };
      upstream = await fetchFirstWorkingCdn(refreshedCdns, tier, trackId, isHead, forwardHeaders, attempted);
    }
  }

  if (!upstream) {
    return jsonResponse({ error: "Stream unavailable on all Muzo CDN instances" }, 404);
  }

  const outHeaders = new Headers(CORS_HEADERS);
  const upstreamCt = (upstream.headers.get("Content-Type") || "").trim();
  if (upstreamCt && !upstreamCt.toLowerCase().includes("application/json") && !upstreamCt.toLowerCase().includes("text/html")) {
    outHeaders.set("Content-Type", upstreamCt);
  } else {
    outHeaders.set("Content-Type", tier === "flac" ? "audio/flac" : "audio/mp4");
  }

  for (const name of ["Content-Length", "Content-Range", "Accept-Ranges", "ETag", "Last-Modified", "Cache-Control"]) {
    const val = upstream.headers.get(name);
    if (val) outHeaders.set(name, val);
  }
  if (!outHeaders.has("Accept-Ranges")) {
    outHeaders.set("Accept-Ranges", "bytes");
  }

  return new Response(isHead ? null : upstream.body, {
    status: upstream.status,
    headers: outHeaders,
  });
}

async function fetchFirstWorkingCdn(cdns, tier, trackId, isHead, headers, attempted) {
  for (const base of cdns) {
    const targetUrl = buildCdnUrl(base, tier, trackId);
    if (attempted.has(targetUrl) || !isAllowedCdnUrl(targetUrl)) continue;
    attempted.add(targetUrl);

    try {
      const res = await fetch(targetUrl, {
        method: isHead ? "HEAD" : "GET",
        headers,
      });
      if (res.ok || res.status === 206 || res.status === 416) {
        const ct = (res.headers.get("Content-Type") || "").toLowerCase();
        if (ct.includes("application/json") || ct.includes("text/html")) {
          res.body?.cancel?.().catch(() => {});
          continue;
        }
        return res;
      }
      res.body?.cancel?.().catch(() => {});
    } catch {
      // Try next CDN instance.
    }
  }
  return null;
}

async function fetchStreamMeta(apiBase, apiKey, trackId) {
  try {
    const streamUrl = new URL(`${apiBase}/api/v1/stream`);
    streamUrl.searchParams.set("id", trackId);
    const res = await fetchWithTimeout(
      streamUrl.toString(),
      {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
        },
      },
      API_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function buildCdnUrl(base, tier, trackId) {
  const path = tier === "flac" ? "muzo/cdn/flac/lossless" : "muzo/cdn/m4a/stream";
  return `${normalizeBase(base)}/${path}/${encodeURIComponent(trackId)}`;
}

function isAllowedCdnUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function getCdnList(configuredCdns) {
  if (configuredCdns.length > 0) return configuredCdns;
  if (discoveredCdns.urls && Date.now() < discoveredCdns.expiresAt) {
    return discoveredCdns.urls;
  }
  return DEFAULT_CDN_INSTANCES;
}

function parseCdnList(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => normalizeBase(s))
    .filter((s) => s.startsWith("https://"));
}

function normalizeBase(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function normalizeQuality(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (v === "m4a" || v === "aac" || v === "high" || v === "low" || v === "320" || v === "128") {
    return "m4a";
  }
  if (v === "lossless" || v === "flac" || v === "lossless_only") {
    return "lossless";
  }
  return "auto";
}

function parseDurationSeconds(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    }
    const parts = trimmed.split(":").map((p) => Number(p));
    if (parts.length >= 2 && parts.length <= 3 && parts.every((n) => Number.isFinite(n) && n >= 0)) {
      const secs = parts.reduce((acc, n) => acc * 60 + n, 0);
      return secs > 0 ? Math.round(secs) : null;
    }
  }
  return null;
}

function pickBestThumbnail(raw) {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (!Array.isArray(raw) || raw.length === 0) return null;
  let best = null;
  let bestScore = -1;
  for (const t of raw) {
    if (typeof t === "string" && t.trim()) {
      if (!best) best = t.trim();
      continue;
    }
    if (t && typeof t.url === "string" && t.url.trim()) {
      const score = (Number(t.width) || 0) * (Number(t.height) || 1);
      if (score >= bestScore) {
        bestScore = score;
        best = t.url.trim();
      }
    }
  }
  return best;
}

function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function jsonResponse(body, status = 200, extraHeaders = undefined) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...CORS_HEADERS,
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(body), { status, headers });
}
