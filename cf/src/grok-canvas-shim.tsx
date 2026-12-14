// Stand-in for the Grok canvas kit ("grok/canvas") so the same template.tsx runs as a normal website.
// Every theme token is a CSS variable, so the System/Light/Dark switch only swaps variables (see index.html).
import React from "react";
export { Fragment, useState, useMemo, useEffect, useRef } from "react";
export type { CSSProperties, ReactNode } from "react";

const v = (name: string) => `var(--${name})`;
const THEME = {
  kind: v("scheme") as any,
  font: { family: v("font") },
  text: {
    primary: v("text"), secondary: v("text2"), onPrimary: v("bg"),
    success: v("success"), danger: v("danger"), accent: v("accent"),
  },
  fill: { primary: v("primary"), secondary: v("surface"), accentSubtle: v("accent-subtle") },
  border: { strong: v("border"), default: v("hairline") },
  dataviz: {
    categorical: [v("dv0"), v("dv1"), v("dv2"), v("dv3")],
    negative: v("dv-neg"),
    other: v("dv-other"),
  },
};
// Any token the template starts using later still resolves to something readable instead of crashing.
function fallback(obj: any, path: string): any {
  return new Proxy(obj, {
    get(t, k) {
      if (typeof k === "symbol") return (t as any)[k];
      if (k in t) { const x = (t as any)[k]; return x && typeof x === "object" && !Array.isArray(x) ? fallback(x, path + "-" + k) : x; }
      return /color|text|ink|fg/i.test(path + k) ? v("text") : v("dv-other");
    },
  });
}
const PROXIED = fallback(THEME, "t");
export function useGrokTheme(): any { return PROXIED; }

export function Page(props: { title?: string; width?: string; children?: React.ReactNode }) {
  return <main className="bx-page">{props.children}</main>;
}
