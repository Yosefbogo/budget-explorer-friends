// Render real controls. Hidden amounts must be absent even from accessible names.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
const require = createRequire(new URL("../cf/package.json", import.meta.url));
const { buildSync } = require("esbuild");
const build = buildSync({
  stdin: {
    contents: `import React from "react";
      import { renderToStaticMarkup } from "react-dom/server";
      import { PrivateAmount } from "./src/live/PrivateAmount";
      export const render = (shown) => renderToStaticMarkup(
        <><PrivateAmount label="assets" shown={shown}>$123.45</PrivateAmount>
        <PrivateAmount label="net worth">$76.54</PrivateAmount></>);`,
    resolveDir: dirname(fileURLToPath(new URL("../cf/package.json", import.meta.url))),
    loader: "jsx",
  },
  jsx: "automatic", format: "cjs", platform: "node", bundle: true, write: false,
});
const mod = { exports: {} };
new Function("module", "exports", "require", build.outputFiles[0].text)(mod, mod.exports, require);
const hidden = mod.exports.render(false);
assert.doesNotMatch(hidden, /123\.45|76\.54/);
assert.match(hidden, /aria-label="Reveal assets"/);
const revealed = mod.exports.render(true);
assert.match(revealed, /\$123\.45/);
assert.doesNotMatch(revealed, /76\.54/);
console.log("Private balances are masked independently in visual and accessible markup.");
