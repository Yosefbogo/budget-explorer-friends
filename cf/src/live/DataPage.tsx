// Import & export in one tab (owner's request 2026-11-30). The two pages are unchanged; a
// two-way switch picks which one shows. /import and /export open the right side.
import { useState } from "react";
import ExportPage from "./ExportPage";
import ImportPage from "./ImportPage";

export default function DataPage(props: { start?: "export" | "import" }) {
  const [side, setSide] = useState<"export" | "import">(props.start || "export");
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, paddingTop: 12 }}>
      <div role="group" aria-label="Import or export" style={{ display: "flex", gap: 2, padding: 3, borderRadius: 12, background: "var(--surface)" }}>
        {(["export", "import"] as const).map((v) => (
          <button key={v} type="button" aria-pressed={side === v} onClick={() => setSide(v)}
            style={{ flex: 1, minHeight: 38, border: 0, borderRadius: 9, background: side === v ? "var(--bg)" : "transparent", color: side === v ? "var(--text)" : "var(--text2)", fontWeight: side === v ? 650 : 500, fontSize: 14, cursor: "pointer", boxShadow: side === v ? "0 1px 3px rgba(0,0,0,.12)" : "none" }}>
            {v === "export" ? "Export" : "Import"}
          </button>
        ))}
      </div>
      {side === "export" ? <ExportPage /> : <ImportPage />}
    </div>
  );
}
