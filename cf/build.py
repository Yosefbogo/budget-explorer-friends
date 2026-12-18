"""Build the standalone Budget Explorer site (dist/index.html) and its Cloudflare Worker (dist/worker.js).
Reads ../template.tsx and a data_block.ts (default ../data_block.ts). Never edits template.tsx.

Production / Workers Builds: python3 cf/build.py --runtime-data
  Splices a placeholder so the Worker injects books from R2 at request time.
  The built Worker must not contain live (or preview) transaction data.

Local preview: python3 cf/build.py preview/data_block.ts
  Splices the synthetic preview dataset so you can open dist/index.html without R2.
"""
import hashlib, json, re, subprocess, sys, os, datetime
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
args = [a for a in sys.argv[1:] if a != "--runtime-data"]
runtime_data = "--runtime-data" in sys.argv[1:]
if runtime_data:
    data = "const DATA: BudgetData = (window as any).__BX_DATA__;\n"
else:
    data_path = args[0] if args else os.path.join(ROOT, "data_block.ts")
    data = open(data_path).read()
tpl = open(os.path.join(ROOT, "template.tsx")).read()
assert "/*__DATA__*/" in tpl, "template.tsx lost its /*__DATA__*/ marker"
src = tpl.replace("/*__DATA__*/", data)
# Website-only readability tweaks (applied to a copy; template.tsx is untouched). Missing patterns are skipped.
TWEAKS = [
    (r"opacity: 0\.8 \}", "opacity: 0.9 }"),                                   # stronger secondary text
    (r"(const catChip: CSSProperties = \{[\s\S]*?fontSize: )13\.5,", r"\g<1>15,"), # bigger category chips
    (r"(const rowChip: CSSProperties = \{[\s\S]*?fontSize: )12,", r"\g<1>13,"),      # slightly larger row category chips on the site
]
for pat, rep in TWEAKS:
    src, n = re.subn(pat, rep, src, count=1)
    if n == 0: print("note: tweak skipped:", pat[:50], file=sys.stderr)
# Net Worth tab: balances may
# appear in DATA.netWorth. Still refuse Finance IDs and anything that looks like
# a full account number in that block; last 4 (mask) only. (Do not scan firstSeen:
# those keys are transaction IDs used by Snapshot.)
if not runtime_data:
    i, j = data.find("netWorth:"), data.find("firstSeen:")
    nw = data[i:j] if i >= 0 and j > i else ""
    if re.search(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", nw):
        sys.exit("refusing to build: Finance UUID in netWorth data")
    if re.search(r"\b\d{6,}\b", nw):
        sys.exit("refusing to build: possible full account number in netWorth data")
open(os.path.join(HERE, "src", "app.generated.tsx"), "w").write(src)
os.makedirs(os.path.join(HERE, "dist"), exist_ok=True)
esbuild = os.path.join(HERE, "node_modules", ".bin", "esbuild")
alias = "--alias:grok/canvas=" + os.path.join(HERE, "src", "grok-canvas-shim.tsx")

def bundle(entry):
    js = subprocess.run([esbuild, os.path.join(HERE, "src", entry), "--bundle", "--minify",
        "--format=iife", "--target=es2019", "--jsx=automatic", "--define:process.env.NODE_ENV=\"production\"", alias],
        capture_output=True, text=True)
    if js.returncode:
        sys.exit(js.stderr or js.stdout)
    return js.stdout.replace("</script", "<\\/script").replace("<!--", "<\\!--")

snap_js = bundle("snapshot.tsx")
live_js = bundle("live.tsx")
if runtime_data and ("Sample Grocery" in snap_js or "Sample Paycheck" in snap_js):
    sys.exit("production snapshot bundle contains preview rows")
snap_name = "snapshot." + hashlib.sha256(snap_js.encode("utf-8")).hexdigest()[:12] + ".js"
live_name = "live." + hashlib.sha256(live_js.encode("utf-8")).hexdigest()[:12] + ".js"
html_tpl = open(os.path.join(HERE, "src", "index.html")).read()
if "/*__BOOT__*/" not in html_tpl:
    sys.exit("index.html lost its /*__BOOT__*/ marker")

def shell(boot):
    return html_tpl.replace("/*__BOOT__*/", boot)

def load_script(name):
    return (
        "(function(){var p=location.pathname;var base=(p==='/budget'||p.indexOf('/budget/')===0)?'/budget':'';"
        "var s=document.createElement('script');s.src=base+'/assets/%s';document.body.appendChild(s);})();" % name
    )

snap_boot = (
    "(async function(){"
    "var p=location.pathname;var base=(p==='/budget'||p.indexOf('/budget/')===0)?'/budget':'';"
    "var root=document.getElementById('root');"
    "try{var res=await fetch(base+'/api/snapshot',{headers:{Accept:'application/json'}});"
    "if(!res.ok)throw new Error(String(res.status));window.__BX_DATA__=await res.json();}"
    "catch(e){root.innerHTML='<p style=\"font:16px system-ui;padding:24px\">Budget data could not be loaded. Please try again in a few minutes.</p>';return;}"
    "var s=document.createElement('script');s.src=base+'/assets/%s';document.body.appendChild(s);"
    "})();" % snap_name
)
live_boot = load_script(live_name)
# The old sheet snapshot is "Budget Grok" (/budget/grok); the Live app keeps the shared title.
if "<title>Budget Explorer</title>" not in html_tpl:
    sys.exit("index.html lost its <title>Budget Explorer</title>")
shell_snapshot = shell(snap_boot).replace("<title>Budget Explorer</title>", "<title>Budget Grok</title>", 1)
shell_live = shell(live_boot)
assets_dir = os.path.join(HERE, "dist", "assets")
os.makedirs(assets_dir, exist_ok=True)
for old in os.listdir(assets_dir):
    os.remove(os.path.join(assets_dir, old))
open(os.path.join(assets_dir, snap_name), "w").write(snap_js)
open(os.path.join(assets_dir, live_name), "w").write(live_js)
# Production shells stay free of the dataset. Preview inlines the snapshot bundle, which
# already has the synthetic dataset compiled in, so dist/index.html opens without the API.
if runtime_data:
    open(os.path.join(HERE, "dist", "index.html"), "w").write(shell_snapshot)
else:
    open(os.path.join(HERE, "dist", "index.html"), "w").write(shell(snap_js).replace("<title>Budget Explorer</title>", "<title>Budget Grok</title>", 1))
open(os.path.join(HERE, "dist", "live.html"), "w").write(shell_live)
built = datetime.datetime.now().strftime("%Y-%m-%d %H:%M ET")
w = open(os.path.join(HERE, "src", "worker_head.js")).read()
books = open(os.path.join(HERE, "src", "books_api.js")).read()
receipt_match = open(os.path.join(HERE, "src", "receipt_match.js")).read()
# Shared with bot/: the matching rules. Spliced in as plain declarations (no module system
# in the website Worker), so "export" is dropped. Names must not clash with the other files.
shared_matching = open(os.path.join(HERE, "..", "shared", "receipt_matching.js")).read()
if re.search(r"^\s*import\s", shared_matching, re.M):
    sys.exit("shared/receipt_matching.js must not import anything (it is spliced into the website Worker)")
shared_matching = re.sub(r"^export ", "", shared_matching, flags=re.M)
# Shared with bot/ too: Trip Mode's card-charge and ATM matching (shared/trip_matching.js).
trip_matching = open(os.path.join(HERE, "..", "shared", "trip_matching.js")).read()
if re.search(r"^\s*import\s", trip_matching, re.M):
    sys.exit("shared/trip_matching.js must not import anything (it is spliced into the website Worker)")
trip_matching = re.sub(r"^export ", "", trip_matching, flags=re.M)
if "/*__BOOKS_API__*/" not in w:
    sys.exit("worker_head.js lost its /*__BOOKS_API__*/ marker")
nicknames = json.load(open(os.path.join(HERE, "src", "live", "account_nicknames.json")))
if "__ACCOUNT_NICKNAMES_JSON__" not in books:
    sys.exit("books_api.js lost its __ACCOUNT_NICKNAMES_JSON__ marker")
books = books.replace("__ACCOUNT_NICKNAMES_JSON__", json.dumps(nicknames, ensure_ascii=False), 1)
statement_import = open(os.path.join(HERE, "src", "statement_import.js")).read()
ai_test = open(os.path.join(HERE, "src", "ai_test.js")).read()
house = json.load(open(os.path.join(HERE, "src", "ai_house_rules.json")))
if "__AI_HOUSE_RULES_JSON__" not in ai_test:
    sys.exit("ai_test.js lost its __AI_HOUSE_RULES_JSON__ marker")
ai_test = ai_test.replace("__AI_HOUSE_RULES_JSON__", json.dumps(house, ensure_ascii=False), 1)
budget_mcp = open(os.path.join(HERE, "src", "budget_mcp.js")).read()
ai_chat = open(os.path.join(HERE, "src", "ai_chat.js")).read()
ai_file = open(os.path.join(HERE, "src", "ai_file.js")).read()
site_settings = open(os.path.join(HERE, "src", "site_settings.js")).read()
trip_api = open(os.path.join(HERE, "src", "trip_api.js")).read()
w = w.replace("/*__BOOKS_API__*/", shared_matching + "\n" + receipt_match + "\n" + books + "\n" + statement_import + "\n" + ai_test + "\n" + ai_chat + "\n" + budget_mcp + "\n" + ai_file + "\n" + site_settings + "\n" + trip_matching + "\n" + trip_api, 1)
w = w.replace("__BUILT_JSON__", json.dumps(built))
w = w.replace("__SHELL_SNAPSHOT_JSON__", json.dumps(shell_snapshot))
w = w.replace("__SHELL_LIVE_JSON__", json.dumps(shell_live))
import base64
inline = re.findall(r"<script>(.*?)</script>", shell_live, re.S)
if len(inline) != 2:
    sys.exit("live shell should have exactly two inline scripts (theme + boot), found %d" % len(inline))
hashes = " ".join("'sha256-%s'" % base64.b64encode(hashlib.sha256(js.encode("utf-8")).digest()).decode() for js in inline)
csp_live = "; ".join([
    "default-src 'self'",
    "script-src 'self' " + hashes + " https://cdn.plaid.com",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self' https://*.plaid.com",
    "frame-src https://cdn.plaid.com",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
])
w = w.replace("__CSP_LIVE_JSON__", json.dumps(csp_live))
w = w.replace("__ASSETS_JSON__", json.dumps({snap_name: snap_js, live_name: live_js}))
trip_sw = open(os.path.join(HERE, "src", "trip_sw.js")).read()
if "__TRIP_SW_JSON__" not in w:
    sys.exit("worker_head.js lost its __TRIP_SW_JSON__ marker")
w = w.replace("__TRIP_SW_JSON__", json.dumps(trip_sw), 1)
# The spliced Worker imports one package (the Anthropic SDK, loaded lazily by
# ai_test.js). esbuild bundles it in so the deployed Worker is still one file.
build_dir = os.path.join(HERE, ".build")
os.makedirs(build_dir, exist_ok=True)
src_path = os.path.join(build_dir, "worker.src.js")
open(src_path, "w").write(w)
bundled = subprocess.run([esbuild, src_path, "--bundle", "--format=esm", "--platform=browser", "--target=es2022",
    "--conditions=workerd,worker,browser", "--log-level=warning", "--outfile=" + os.path.join(HERE, "dist", "worker.js")],
    capture_output=True, text=True)
if bundled.returncode:
    sys.exit(bundled.stderr or bundled.stdout)
w = open(os.path.join(HERE, "dist", "worker.js")).read()
html = shell_snapshot
# Put the Worker in its own directory so Wrangler does not also upload
# sibling files such as dist/index.html as extra modules.
deploy_dir = os.path.join(HERE, "deploy")
os.makedirs(deploy_dir, exist_ok=True)
for name in os.listdir(deploy_dir):
    os.remove(os.path.join(deploy_dir, name))
open(os.path.join(deploy_dir, "worker.js"), "w").write(w)
mode = "runtime-data" if runtime_data else "preview-or-baked"
print("built", len(html), "bytes html,", len(w), "bytes worker,", built, mode)
