import { registerHooks } from "node:module";

const stub = new URL("./cloudflare-workers-stub.js", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: stub, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
