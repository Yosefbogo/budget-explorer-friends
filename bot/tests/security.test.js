import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import worker from "../src/index.js";

const BASE = "https://budget-bot.example.workers.dev";
const SETUP_TOKEN = "setup-token-test";
const BOT_TOKEN = "bot-token-test";
const CHAT = "424242";
const PROD_SECRET = "prod-secret-test";
const SENTINEL = "access-sandbox-SENTINEL";
const KID = "11111111-2222-4333-8444-555555555555";

function mockKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

function makeEnv(over = {}) {
  return {
    PLAID_CLIENT_ID: "client-test",
    PLAID_SECRET: "sandbox-secret-test",
    PLAID_SECRET_PROD: PROD_SECRET,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_CHAT_ID: CHAT,
    SETUP_TOKEN,
    AI: { async run() { return { response: "{}" }; } },
    ...over,
    KV: over.KV || mockKV(),
  };
}

function mockCtx() {
  const jobs = [];
  return {
    waitUntil(p) {
      jobs.push(Promise.resolve(p));
    },
    flush() {
      return Promise.all(jobs);
    },
  };
}

async function call(env, url, { method = "GET", headers = {}, body, fetchImpl } = {}) {
  const calls = [];
  globalThis.fetch = fetchImpl || (async (u, init) => {
    calls.push({ url: String(u), init });
    if (String(u).includes("api.telegram.org")) return new Response(JSON.stringify({ ok: true, result: true, description: "Webhook was set" }));
    return new Response("{}", { status: 500 });
  });
  const ctx = mockCtx();
  const res = await worker.fetch(new Request(url, { method, headers, body }), env, ctx);
  const text = await res.text();
  await ctx.flush();
  return { status: res.status, text, calls, env };
}

function assertClean(text, label) {
  for (const secret of [SENTINEL, "google-SENTINEL", SETUP_TOKEN, PROD_SECRET, BOT_TOKEN, "access_token"]) {
    assert.equal(String(text).includes(secret), false, label);
  }
}

async function hookSecret(token) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

function b64url(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Hex(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function makeSigner() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  jwk.alg = "ES256";
  jwk.kid = KID;
  async function sign(payload) {
    const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: "ES256", kid: KID, typ: "JWT" })));
    const body = b64url(new TextEncoder().encode(JSON.stringify(payload)));
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(`${header}.${body}`)));
    return `${header}.${body}.${b64url(sig)}`;
  }
  return { jwk, sign };
}

function plaidFetch(jwk, calls) {
  return async (u, init) => {
    calls.push({ url: String(u), init });
    const url = String(u);
    if (url.includes("/webhook_verification_key/get")) {
      return new Response(JSON.stringify({ key: { ...jwk, expired_at: null } }));
    }
    if (url.includes("/link/token/get")) return new Response(JSON.stringify({ link_sessions: [] }));
    if (url.includes("api.telegram.org")) return new Response(JSON.stringify({ ok: true, result: true }));
    return new Response(JSON.stringify({ error_code: "UNEXPECTED" }), { status: 500 });
  };
}

describe("security", { concurrency: false }, () => {
test("root returns ok and does not dump KV", async () => {
  const env = makeEnv();
  await env.KV.put("items", JSON.stringify({ it: { access_token: SENTINEL, cursor: "", name: "Test Bank" } }));
  await env.KV.put("gtoken", JSON.stringify({ token: "google-SENTINEL" }));
  const root = await call(env, BASE + "/");
  assert.equal(root.status, 200);
  assert.equal(root.text, "ok");
  assertClean(root.text, "/");
  assert.equal(root.calls.length, 0);
  for (const path of ["/kv", "/items", "/debug", "/plaid", "/webhook", "/setup", "/link", "/api/transactions", "/api/link-token", "/api/exchange", "/run"]) {
    const res = await call(env, BASE + path);
    assert.equal(res.status, 404, path);
    assert.equal(res.text, "not found");
    assertClean(res.text, path);
    assert.equal(res.calls.length, 0, path);
  }
});

test("setup and the old link page stay closed", async () => {
  const env = makeEnv();
  const headers = { "X-Setup-Token": SETUP_TOKEN };
  for (const [method, path] of [["POST", "/setup"], ["GET", "/setup"], ["GET", "/link"], ["POST", "/api/link-token"], ["POST", "/api/exchange"], ["GET", "/api/transactions"]]) {
    const res = await call(env, BASE + path, { method, headers, body: method === "POST" ? "{}" : undefined });
    assert.equal(res.status, 404, path);
    assert.equal(res.text, "not found");
    assert.equal(res.calls.length, 0, path);
  }
  const preview = await call(env, "https://preview-budget-bot.example.workers.dev/setup", { method: "POST", headers });
  assert.equal(preview.status, 404);
  assert.equal(preview.calls.length, 0);
});

test("plaid rejects a missing or bad signature and does not finish the link", async () => {
  const env = makeEnv();
  await env.KV.put("pending_link", "link-sandbox-test");
  const missing = await call(env, BASE + "/plaid", { method: "POST", body: "{}" });
  assert.equal(missing.status, 401);
  assert.equal(missing.calls.length, 0);
  assert.equal(await env.KV.get("plaid_sync_pending"), null);

  const garbage = await call(env, BASE + "/plaid", {
    method: "POST",
    headers: { "Plaid-Verification": "aaa.bbb.ccc" },
    body: "{}",
  });
  assert.equal(garbage.status, 401);
  assert.equal(garbage.calls.length, 0);

  const { jwk, sign } = await makeSigner();
  const raw = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE" });
  const jwt = await sign({ iat: Math.floor(Date.now() / 1000), request_body_sha256: "ab".repeat(32) });
  const calls = [];
  globalThis.fetch = plaidFetch(jwk, calls);
  const ctx = mockCtx();
  const res = await worker.fetch(
    new Request(BASE + "/plaid", { method: "POST", headers: { "Plaid-Verification": jwt }, body: raw }),
    env,
    ctx
  );
  assert.equal(res.status, 401);
  await ctx.flush();
  assert.equal(calls.some((c) => c.url.includes("/transactions/sync")), false);
  assert.equal(calls.some((c) => c.url.includes("/link/token/get")), false);
  assert.equal(await env.KV.get("plaid_sync_pending"), null);
  assertClean(await res.text(), "bad hash");
});

test("plaid accepts a valid webhook, sets a flag, and does not sync or write", async () => {
  const env = makeEnv();
  await env.KV.put("items", JSON.stringify({ it: { access_token: SENTINEL, cursor: "", name: "Test Bank" } }));
  await env.KV.put("pending_link", "link-sandbox-test");
  const { jwk, sign } = await makeSigner();
  const raw = JSON.stringify({ webhook_type: "TRANSACTIONS", webhook_code: "SYNC_UPDATES_AVAILABLE", item_id: "item-test" });
  const hash = await sha256Hex(new TextEncoder().encode(raw));
  const jwt = await sign({ iat: Math.floor(Date.now() / 1000), request_body_sha256: hash });
  const calls = [];
  globalThis.fetch = plaidFetch(jwk, calls);

  async function post() {
    const ctx = mockCtx();
    const res = await worker.fetch(
      new Request(BASE + "/plaid", { method: "POST", headers: { "Plaid-Verification": jwt }, body: raw }),
      env,
      ctx
    );
    const text = await res.text();
    await ctx.flush();
    return { status: res.status, text };
  }

  const first = await post();
  assert.equal(first.status, 200);
  assert.equal(first.text, "ok");
  assertClean(first.text, "plaid ok");
  assert.equal(await env.KV.get("plaid_sync_pending"), "1");
  assert.equal(calls.filter((c) => c.url.includes("/webhook_verification_key/get")).length, 1);
  assert.equal(calls.filter((c) => c.url.includes("/link/token/get")).length, 0);
  assert.equal(calls.some((c) => c.url.includes("/transactions/sync")), false);
  const cached = JSON.parse(await env.KV.get("plaid_wk:" + KID));
  assert.equal(cached.kty, "EC");
  assert.equal(Object.hasOwn(cached, "d"), false);
  assertClean(JSON.stringify(cached), "cached key");

  const second = await post();
  assert.equal(second.status, 200);
  assert.equal(calls.filter((c) => c.url.includes("/webhook_verification_key/get")).length, 1);
});

test("plaid rejects a webhook older than five minutes", async () => {
  const env = makeEnv();
  const { jwk, sign } = await makeSigner();
  const raw = JSON.stringify({ webhook_type: "ITEM", webhook_code: "ERROR" });
  const hash = await sha256Hex(new TextEncoder().encode(raw));
  const jwt = await sign({ iat: Math.floor(Date.now() / 1000) - 301, request_body_sha256: hash });
  const calls = [];
  globalThis.fetch = plaidFetch(jwk, calls);
  const ctx = mockCtx();
  const res = await worker.fetch(
    new Request(BASE + "/plaid", { method: "POST", headers: { "Plaid-Verification": jwt }, body: raw }),
    env,
    ctx
  );
  assert.equal(res.status, 401);
  await ctx.flush();
  assert.equal(calls.some((c) => c.url.includes("/link/token/get")), false);
});

test("telegram routes return 404 and do not call out", async () => {
  const env = makeEnv();
  await env.KV.put("items", JSON.stringify({ it: { access_token: SENTINEL, cursor: "", name: "Test Bank" } }));
  const secret = await hookSecret(BOT_TOKEN);
  for (const [headers, body] of [
    [{}, JSON.stringify({ message: { chat: { id: CHAT }, text: "/run" } })],
    [{ "X-Telegram-Bot-Api-Secret-Token": "not-the-secret" }, JSON.stringify({ message: { chat: { id: CHAT }, text: "/banks" } })],
    [{ "X-Telegram-Bot-Api-Secret-Token": secret }, JSON.stringify({ message: { chat: { id: Number(CHAT) }, text: "/banks" } })],
    [{ "X-Telegram-Bot-Api-Secret-Token": secret }, JSON.stringify({
      message: { chat: { id: 999999 }, text: "/run" },
      callback_query: { id: "cb", from: { id: 999999 }, data: "0|store", message: { chat: { id: 999999 }, message_id: 1 } },
      widget_query: { from: { id: Number(CHAT) }, data: "{}" },
    })],
  ]) {
    const res = await call(env, BASE + "/webhook", { method: "POST", headers, body });
    assert.equal(res.status, 404);
    assert.equal(res.text, "not found");
    assert.equal(res.calls.length, 0);
    assertClean(res.text, "webhook");
  }
  assert.equal(await env.KV.get("items") !== null, true);
});

test("the bank sync does not build webhook URLs from arbitrary requests or list KV", () => {
  const workerSrc = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.equal(workerSrc.includes('url.origin + "/webhook"'), false);
  assert.equal(workerSrc.includes('url.origin + "/plaid"'), false);
  assert.equal(workerSrc.includes("KV.list"), false);
});
});
