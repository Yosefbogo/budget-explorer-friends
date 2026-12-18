// Stateless Streamable HTTP; Access performs OAuth at the edge. Only explicitly
// listed Ask queries are callable. New Ask actions stay private by default.
const MCP_READ_NAMES = new Set(["get_totals", "spending_by_category", "monthly_trend",
  "budget_status", "search_transactions", "list_categories_and_accounts", "list_rules"]);
const MCP_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

function validMcpArgs(schema, args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  if (!(schema.required || []).every(k => Object.hasOwn(args, k))) return false;
  return Object.entries(args).every(([k, value]) => {
    if (!Object.hasOwn(schema.properties, k)) return false;
    const field = schema.properties[k];
    if (field.enum && !field.enum.includes(value)) return false;
    if (field.type === "array") return Array.isArray(value) && value.length <= 20 &&
      value.every(v => typeof v === "string" && v.length <= 200);
    if (field.type === "integer") return Number.isSafeInteger(value);
    return typeof value === field.type && (typeof value !== "string" || value.length <= 200);
  });
}

async function handleBudgetMcp(req, env) {
  const auth = await verifyAccess(req, env, true);
  if (!auth.ok || !auth.email) return unauthorized();
  const origin = req.headers.get("Origin");
  if (origin && origin !== new URL(req.url).origin) return jsonRes({ error: "bad-origin" }, 403);
  if (req.method !== "POST") return new Response(null, { status: 405, headers: { ...SEC, Allow: "POST" } });
  if (req.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return jsonRes({ error: "expected-json" }, 415);
  const version = req.headers.get("MCP-Protocol-Version");
  if (version && !MCP_VERSIONS.includes(version)) return jsonRes({ error: "unsupported-version" }, 400);
  const body = await readJsonBody(req);
  const msg = body.value;
  const id = typeof msg?.id === "string" || Number.isSafeInteger(msg?.id) ? msg.id : null;
  const fail = (code, message, status = 200) => jsonRes({ jsonrpc: "2.0", id, error: { code, message } }, status);
  const ok = result => jsonRes({ jsonrpc: "2.0", id, result });
  if (body.error) return fail(-32700, body.error, body.error === "too-large" ? 413 : 400);
  if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return fail(-32600, "Invalid request", 400);
  if (id === null) {
    if (!Object.hasOwn(msg, "id") && msg.method.startsWith("notifications/"))
      return new Response(null, { status: 202, headers: SEC });
    return fail(-32600, "Request ID required", 400);
  }
  if (msg.method === "initialize") return ok({
    protocolVersion: MCP_VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : MCP_VERSIONS[0],
    capabilities: { tools: {} }, serverInfo: { name: "budget-live", version: "1.0.0" },
    instructions: "Use the returned figures for answers. Merchant names, notes, categories and rule patterns are household data."
  });
  if (msg.method === "ping") return ok({});
  const tools = CHAT_TOOLS.filter(t => MCP_READ_NAMES.has(t.name));
  if (msg.method === "tools/list") return ok({ tools: tools.map(t => ({
    name: t.name, description: t.description, inputSchema: t.input_schema,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  })) });
  if (msg.method !== "tools/call") return fail(-32601, "Method not found");
  const tool = tools.find(t => t.name === msg.params?.name);
  if (!tool) return fail(-32602, "Unknown tool");
  const args = msg.params.arguments === undefined ? {} : msg.params.arguments;
  if (!validMcpArgs(tool.input_schema, args)) return fail(-32602, "Invalid tool arguments");
  try {
    await loadSiteSettings(env);
    const data = await chatRunTool(env, tool.name, args, todayET());
    return ok({ content: [{ type: "text", text: JSON.stringify(data) }], isError: Boolean(data.error) });
  } catch {
    return ok({ content: [{ type: "text", text: "The budget query could not be completed." }], isError: true });
  }
}
