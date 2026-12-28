#!/usr/bin/env node
/**
 * Zero-dependency Cloudflare Workers deployer (works on Android/Termux without wrangler/workerd).
 *
 * Uses Cloudflare's official REST API to:
 *   1. Auto-detect your Cloudflare Account ID (unless CF_ACCOUNT_ID is set)
 *   2. Upload src/index.js as an ES module Worker with encrypted secret bindings
 *   3. Enable the *.workers.dev subdomain route
 *   4. Print & verify the final BitChord manifest.json URL
 *
 * Secrets are read ONLY from environment variables (never saved to disk):
 *   CF_API_TOKEN  (required) — Cloudflare API Token with "Edit Cloudflare Workers"
 *   MUZO_API_KEY  (required) — Your NEW rotated Muzo Data API key
 *   ADDON_SECRET  (optional) — Random secret path segment (auto-generated if omitted)
 *   WORKER_NAME   (optional) — Defaults to "bitchord-muzo-addon"
 *   CF_ACCOUNT_ID (optional) — Auto-detected if omitted
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const API = "https://api.cloudflare.com/client/v4";

const cfToken = (process.env.CF_API_TOKEN || "").trim();
const muzoKey = (process.env.MUZO_API_KEY || "").trim();
const workerName = (process.env.WORKER_NAME || "bitchord-muzo-addon").trim();
const addonSecret =
  (process.env.ADDON_SECRET || "").trim() ||
  crypto.randomBytes(16).toString("hex");
const muzoBase = (process.env.MUZO_API_BASE || "https://data.kouzu.in").trim();

if (!cfToken) {
  console.error("Missing CF_API_TOKEN environment variable.");
  process.exit(1);
}
if (!muzoKey) {
  console.error("Missing MUZO_API_KEY environment variable.");
  process.exit(1);
}
if (!/^[a-z0-9-]+$/.test(workerName)) {
  console.error("WORKER_NAME must contain only lowercase letters, numbers, and hyphens.");
  process.exit(1);
}

const headers = {
  Authorization: `Bearer ${cfToken}`,
};

async function cfJson(endpoint, init = {}) {
  const res = await fetch(`${API}${endpoint}`, {
    ...init,
    headers: { ...headers, ...(init.headers || {}) },
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    const details = (data.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ");
    throw new Error(`Cloudflare API ${endpoint} failed (HTTP ${res.status}): ${details || "unknown error"}`);
  }
  return data.result;
}

async function main() {
  let accountId = (process.env.CF_ACCOUNT_ID || "").trim();
  if (!accountId) {
    console.log("1/4 Detecting Cloudflare account...");
    const accounts = await cfJson("/accounts");
    if (!Array.isArray(accounts) || accounts.length === 0) {
      throw new Error(
        "No Cloudflare accounts returned. Ensure your API token includes Account -> Account Settings -> Read or set CF_ACCOUNT_ID manually.",
      );
    }
    accountId = accounts[0].id;
    console.log(`    Using account: ${accounts[0].name} (${accountId})`);
  } else {
    console.log(`1/4 Using provided account ID: ${accountId}`);
  }

  console.log(`2/4 Uploading Worker "${workerName}" with encrypted secrets...`);
  const scriptPath = path.join(__dirname, "src", "index.js");
  const scriptSource = fs.readFileSync(scriptPath, "utf8");

  const metadata = {
    main_module: "index.js",
    compatibility_date: "2026-01-01",
    bindings: [
      { name: "MUZO_API_BASE", type: "plain_text", text: muzoBase },
      { name: "MUZO_API_KEY", type: "secret_text", text: muzoKey },
      { name: "ADDON_SECRET", type: "secret_text", text: addonSecret },
    ],
  };

  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify(metadata)], { type: "application/json" }),
    "metadata.json",
  );
  form.append(
    "index.js",
    new Blob([scriptSource], { type: "application/javascript+module" }),
    "index.js",
  );

  await cfJson(`/accounts/${accountId}/workers/scripts/${workerName}`, {
    method: "PUT",
    body: form,
  });

  console.log("3/4 Enabling workers.dev route...");
  let subdomain = "";
  try {
    const sub = await cfJson(`/accounts/${accountId}/workers/subdomain`);
    subdomain = sub.subdomain;
  } catch (err) {
    console.warn(`    Could not read workers.dev subdomain: ${err.message}`);
  }

  await cfJson(`/accounts/${accountId}/workers/scripts/${workerName}/subdomain`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });

  if (!subdomain) {
    console.log("\nDeployed successfully!");
    console.log(`ADDON_SECRET: ${addonSecret}`);
    console.log("Enable/check your workers.dev subdomain in Cloudflare dashboard, then use:");
    console.log(`https://${workerName}.<your-subdomain>.workers.dev/${addonSecret}/manifest.json`);
    return;
  }

  const baseUrl = `https://${workerName}.${subdomain}.workers.dev/${addonSecret}`;
  const manifestUrl = `${baseUrl}/manifest.json`;

  console.log("4/4 Verifying deployed manifest...");
  try {
    const check = await fetch(manifestUrl);
    if (check.ok) {
      const m = await check.json();
      console.log(`    Verified: ${m.name} v${m.version} (${m.id})`);
    } else {
      console.log(`    Manifest returned HTTP ${check.status} (DNS may take a few seconds to propagate).`);
    }
  } catch (err) {
    console.log(`    Could not verify immediately (${err.message}); wait ~15 seconds and retry.`);
  }

  console.log("\n========================================");
  console.log("DONE! Paste this URL into BitChord:");
  console.log(manifestUrl);
  console.log("========================================");
  console.log(`ADDON_SECRET (save this if re-deploying): ${addonSecret}`);
}

main().catch((err) => {
  console.error("\nDeploy failed:", err.message);
  process.exit(1);
});
