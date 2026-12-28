# Muzo → BitChord Addon (Cloudflare Worker)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/K0travan/bitchord-muzo-addon)

A zero-dependency Cloudflare Worker that turns your **Muzo Data API** (`data.kouzu.in`) into a custom **BitChord** HTTP addon:

- **Search:** Proxies `GET /api/v1/ytm/search?filter=songs` (`X-API-Key`) and maps results to BitChord's `AddonTrack` schema.
- **Stream resolution:** Probes **lossless FLAC** first across Muzo's 3 CDN workers, automatically falls back to **M4A / AAC** if FLAC isn't available (or honors your choice in BitChord's quality picker).
- **Audio proxy:** Streams audio bytes with `Authorization: Bearer <MUZO_API_KEY>` injected server-side, full HTTP `Range` (`206 Partial Content`) forwarding for seeking, and automatic failover across all 3 CDN workers (plus dynamic discovery via `/api/v1/stream` if all defaults fail).
- **Private URL:** Everything sits behind `/{ADDON_SECRET}/...` so your key is never exposed.

> **Security reminder:** Rotate your Muzo API key on `data.kouzu.in` if you ever pasted it in chat or committed it anywhere. Never put real keys in `wrangler.toml`.

## Deploy to Cloudflare Workers

1. **Install Wrangler & log in** (on your phone/Termux or PC with Node.js):
   ```bash
   npm install -g wrangler
   wrangler login
   ```

2. **Deploy the worker** from this folder:
   ```bash
   wrangler deploy
   ```

3. **Set your two secrets** (stored encrypted by Cloudflare):
   ```bash
   wrangler secret put MUZO_API_KEY
   # paste your NEW rotated Muzo API key

   wrangler secret put ADDON_SECRET
   # paste a random secret string, e.g. from: node -e "console.log(crypto.randomUUID().replaceAll('-',''))"
   ```

4. **Test your deployed URL** in a browser:
   ```
   https://<your-worker>.workers.dev/<ADDON_SECRET>/health
   https://<your-worker>.workers.dev/<ADDON_SECRET>/manifest.json
   ```

5. **Add to BitChord:**
   - Open BitChord → **Settings → Sources → Add custom addon**
   - Paste:
     ```
     https://<your-worker>.workers.dev/<ADDON_SECRET>/manifest.json
     ```
   - *(Note: Because this is a self-hosted addon without `bitchordAuth` Android device attestation, BitChord may label it as "out of date" in the Sources list—it still works normally for playback and downloads.)*

## Quality Modes (in BitChord)
- **auto** (default): Tries lossless FLAC first; falls back to M4A if FLAC isn't available.
- **lossless**: FLAC only (lets BitChord fall back to YouTube/other addons if missing).
- **m4a**: M4A / AAC directly.

## Local Tests
```bash
npm test
```

## Optional Env Vars (`wrangler.toml` `[vars]`)
- `MUZO_API_BASE` — Defaults to `https://data.kouzu.in`.
- `MUZO_CDN_INSTANCES` — Comma-separated list of CDN worker URLs if Muzo ever rotates them.
