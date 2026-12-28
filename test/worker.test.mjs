import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const ENV = {
  MUZO_API_KEY: "muzo_test_key_redacted",
  ADDON_SECRET: "test-secret-1234",
  MUZO_API_BASE: "https://data.kouzu.in",
};

const BASE = `https://addon.example.com/${ENV.ADDON_SECRET}`;

function mockFetch(handler) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return () => {
    globalThis.fetch = original;
  };
}

test("rejects missing or wrong secret path", async () => {
  const r1 = await worker.fetch(new Request("https://addon.example.com/manifest.json"), ENV);
  assert.equal(r1.status, 404);
  const r2 = await worker.fetch(new Request("https://addon.example.com/wrong/manifest.json"), ENV);
  assert.equal(r2.status, 404);
});

test("returns valid BitChord manifest.json", async () => {
  const res = await worker.fetch(new Request(`${BASE}/manifest.json`), ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.id, "in.kouzu.muzo.bitchord");
  assert.deepEqual(data.resources, ["search", "stream"]);
  assert.equal(data.allowDownloads, 1);
  assert.equal(data.settings[0].key, "quality");
  assert.equal(data.settings[0].default, "auto");
});

test("search maps Muzo YTM songs to BitChord AddonTrack schema", async () => {
  const restore = mockFetch(async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, "https://data.kouzu.in");
    assert.equal(parsed.pathname, "/api/v1/ytm/search");
    assert.equal(parsed.searchParams.get("filter"), "songs");
    assert.equal(parsed.searchParams.get("q"), "self aware temper city");
    assert.equal(init.headers["X-API-Key"], ENV.MUZO_API_KEY);
    return new Response(
      JSON.stringify({
        query: "self aware temper city",
        filter: "songs",
        count: 2,
        items: [
          {
            type: "song",
            id: "R-hYM3BqTbA",
            title: "Self Aware",
            artists: [{ name: "Temper City", id: "UC123" }],
            album: { name: "Self Aware - Single" },
            duration: "3:42",
            thumbnails: [
              { url: "https://img/small.jpg", width: 120, height: 120 },
              { url: "https://img/big.jpg", width: 544, height: 544 },
            ],
          },
          {
            type: "album",
            id: "MPREb_K8qWMWVqXGi",
            title: "Should Be Filtered Out",
          },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });

  try {
    const res = await worker.fetch(new Request(`${BASE}/search?q=self+aware+temper+city&quality=auto`), ENV);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.tracks.length, 1);
    assert.deepEqual(data.tracks[0], {
      id: "R-hYM3BqTbA",
      title: "Self Aware",
      artist: "Temper City",
      album: "Self Aware - Single",
      duration: 222,
      artworkURL: "https://img/big.jpg",
      format: "flac",
      audioQuality: "LOSSLESS",
    });
  } finally {
    restore();
  }
});

test("stream falls back from FLAC to M4A when FLAC is unavailable", async () => {
  const seen = [];
  const restore = mockFetch(async (url, init) => {
    seen.push({ url: String(url), auth: init.headers.Authorization, range: init.headers.Range });
    if (String(url).includes("/flac/lossless/")) {
      return new Response(null, { status: 404 });
    }
    if (String(url).includes("/api/v1/stream")) {
      return new Response(JSON.stringify({}), { status: 404 });
    }
    if (String(url).includes("/m4a/stream/")) {
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "Content-Type": "audio/mp4", "Content-Range": "bytes 0-0/100" },
      });
    }
    return new Response(null, { status: 404 });
  });

  try {
    const res = await worker.fetch(new Request(`${BASE}/stream/R-hYM3BqTbA?quality=auto`), ENV);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.url, `${BASE}/audio/m4a/R-hYM3BqTbA.m4a`);
    assert.equal(data.format, "m4a");
    assert.equal(data.codec, "aac");
    assert.equal(data.container, "mp4");
    assert.equal(data.encrypted, false);
    assert.ok(seen.every((s) => s.auth === `Bearer ${ENV.MUZO_API_KEY}`));
  } finally {
    restore();
  }
});

test("stream returns FLAC with CDN failover when first worker fails", async () => {
  let flacCalls = 0;
  const restore = mockFetch(async (url) => {
    if (String(url).includes("/flac/lossless/")) {
      flacCalls++;
      if (flacCalls === 1) return new Response("error", { status: 502 });
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 0-0/1000" },
      });
    }
    return new Response(null, { status: 404 });
  });

  try {
    const res = await worker.fetch(new Request(`${BASE}/stream/sM7-oYA__fk?quality=auto`), ENV);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.url, `${BASE}/audio/flac/sM7-oYA__fk.flac`);
    assert.equal(data.format, "flac");
    assert.equal(data.codec, "flac");
    assert.equal(data.container, "flac");
    assert.equal(flacCalls, 2);
  } finally {
    restore();
  }
});

test("audio proxy forwards Range headers and streams 206 with failover", async () => {
  const calls = [];
  const restore = mockFetch(async (url, init) => {
    calls.push({ url: String(url), headers: init.headers });
    if (calls.length === 1) {
      return new Response(JSON.stringify({ error: "busy" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("fLaC", {
      status: 206,
      headers: {
        "Content-Type": "audio/flac",
        "Content-Range": "bytes 0-3/1024",
        "Content-Length": "4",
        "Accept-Ranges": "bytes",
      },
    });
  });

  try {
    const res = await worker.fetch(
      new Request(`${BASE}/audio/flac/sM7-oYA__fk.flac`, {
        headers: { Range: "bytes=0-3" },
      }),
      ENV,
    );
    assert.equal(res.status, 206);
    assert.equal(res.headers.get("Content-Type"), "audio/flac");
    assert.equal(res.headers.get("Content-Range"), "bytes 0-3/1024");
    assert.equal(res.headers.get("Accept-Ranges"), "bytes");
    assert.equal(await res.text(), "fLaC");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].headers.Range, "bytes=0-3");
    assert.equal(calls[1].headers.Authorization, `Bearer ${ENV.MUZO_API_KEY}`);
  } finally {
    restore();
  }
});

test("rejects invalid track ids", async () => {
  const r1 = await worker.fetch(new Request(`${BASE}/stream/..%2Fetc`), ENV);
  assert.equal(r1.status, 400);
  const r2 = await worker.fetch(new Request(`${BASE}/audio/flac/bad!id`), ENV);
  assert.equal(r2.status, 400);
});
