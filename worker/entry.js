// The one Worker a friend deploys. It joins the two parts of Budget Explorer:
//   - the website (built by cf/build.py into cf/deploy/worker.js), and
//   - the bank sync (bot/src/index.js): Plaid, the daily refresh, the /plaid webhook.
// The website talks to the bank sync through env.BUDGET_BOT, which here is a direct,
// in-process object instead of a separate Worker.
import site from "../cf/deploy/worker.js";
import bot, { BudgetBotRPC } from "../bot/src/index.js";

// The bank sync reads PLAID_SECRET_PROD. Friends set one secret, PLAID_SECRET.
// It also reads env.KV; here that is the website's one store, BX_PREFS. The bank sync's
// keys ("items", "plaid_sync_pending", "plaid_wk:*") never clash with the website's.
// PUBLIC_ORIGIN is this site's own address, used for Plaid's webhook URL.
function botEnv(env, origin) {
  return { ...env, KV: env.KV || env.BX_PREFS, PLAID_SECRET_PROD: env.PLAID_SECRET_PROD || env.PLAID_SECRET, PUBLIC_ORIGIN: origin || "" };
}

function localBot(env, origin, ctx) {
  const rpc = Object.create(BudgetBotRPC.prototype);
  rpc.env = botEnv(env, origin);
  rpc.ctx = ctx;
  return rpc;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Plaid webhooks: checked with Plaid's signature inside the bank sync, never Access.
    if (request.method === "POST" && url.pathname === "/plaid") return bot.fetch(request, botEnv(env, url.origin), ctx);
    return site.fetch(request, { ...env, BUDGET_BOT: localBot(env, url.origin, ctx) }, ctx);
  },
  async scheduled(event, env, ctx) {
    await Promise.all([
      site.scheduled(event, env, ctx),
      bot.scheduled(event, botEnv(env, ""), ctx),
    ]);
  },
  async email(message, env, ctx) {
    return bot.email(message, botEnv(env, ""), ctx);
  },
};
