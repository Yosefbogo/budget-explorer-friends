import { useState } from "react";
import { api, ApiError, explain } from "./api";
import { invalidateActivity } from "./activity";
import { Banner, Money, PageHeader, Section, btn, field, muted, pageStyle, primary } from "./ui";

type PreviewRow = { date: string; name: string; amount: number; duplicate: boolean };
type Preview = { rows: PreviewRow[]; new_count: number; duplicate_count: number };
type ImportResult = { imported: number; duplicate_count: number; rules_pending?: boolean };

const maxBytes = 1_000_000;
const importPath = "/api/books/import";
const errors: Record<string, string> = {
  "csv-account-name": "Enter an account name of up to 120 characters.",
  "csv-account-mask": "Enter four digits or leave the last four blank.",
  "csv-size": "These files are too large for one upload. Preview fewer files at a time.",
  "csv-limit": "An upload can contain up to 2,500 transactions. Preview fewer files at a time.",
  "csv-empty": "The selected files contain no transactions.",
  "csv-header": "The file is missing the expected American Express export columns.",
  "csv-format": "Check the CSV formatting and export the file again if needed.",
  "csv-row": "Check the date, description, amount, and reference on this record.",
  "csv-migration": "The statement import migration needs to be applied to budget-db.",
};
const cell = { padding: "8px 4px", borderBottom: "1px solid var(--hairline)", overflowWrap: "anywhere", verticalAlign: "top" } as const;

function importError(error: unknown, files: File[]) {
  if (!(error instanceof ApiError)) return "The selected files could not be read.";
  const message = errors[error.message];
  if (!message) return explain(error);
  const file = files[error.data.file]?.name;
  return file && error.data.row ? file + ", record " + error.data.row + ". " + message : message;
}

export default function ImportPage() {
  const [accountName, setAccountName] = useState("");
  const [accountMask, setAccountMask] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [statements, setStatements] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const account = { account_name: accountName.trim(), account_mask: accountMask.trim() };
  const clearPreview = () => {
    setStatements([]);
    setPreview(null);
    setResult(null);
    setError("");
  };

  const previewFiles = async () => {
    clearPreview();
    setBusy(true);
    try {
      if (files.reduce((bytes, file) => bytes + file.size, 0) > maxBytes) throw new ApiError("csv-size");
      const text = await Promise.all(files.map((file) => file.text()));
      const data: Preview = await api(importPath + "/preview", { ...account, files: text });
      setStatements(text);
      setPreview(data);
    } catch (e) { setError(importError(e, files)); }
    finally { setBusy(false); }
  };

  const confirmImport = async () => {
    setError("");
    setBusy(true);
    try {
      const data: ImportResult = await api(importPath, { ...account, files: statements });
      invalidateActivity();
      setResult(data);
      setPreview(null);
      setStatements([]);
    } catch (e) { setError(importError(e, files)); }
    finally { setBusy(false); }
  };

  return (
    <div data-screen="import" style={pageStyle} aria-busy={busy}>
      <PageHeader title="Import statements" />
      <Section title="Import statements" hint="American Express CSV">
        <label htmlFor="statement-account" style={muted}>Account name</label>
        <input id="statement-account" type="text" style={field} value={accountName} maxLength={120} disabled={busy}
          aria-describedby="statement-account-hint" onChange={(e) => {
            setAccountName(e.target.value);
            clearPreview();
          }} />
        <p id="statement-account-hint" style={muted}>Use the same name to add to an existing manual account. A new name creates a closed manual credit card.</p>
        <label htmlFor="statement-mask" style={muted}>Last four digits for a new account (optional)</label>
        <input id="statement-mask" type="text" inputMode="numeric" style={field} value={accountMask} maxLength={4} disabled={busy}
          onChange={(e) => {
            setAccountMask(e.target.value);
            clearPreview();
          }} />
        <label htmlFor="statement-files" style={muted}>Choose one or more statement CSVs.</label>
        <input id="statement-files" type="file" accept=".csv,text/csv" multiple disabled={busy}
          style={{ ...btn, width: "100%", borderRadius: 10, padding: "10px 12px", boxSizing: "border-box" }}
          onChange={(e) => {
            setFiles(Array.from(e.target.files || []));
            clearPreview();
          }} />
        <button type="button" style={preview ? btn : primary} onClick={previewFiles}
          disabled={busy || !account.account_name || !files.length}>
          {busy && !preview ? "Reading…" : "Preview CSVs"}
        </button>
      </Section>
      <Banner text={error} />
      {preview && (
        <Section title="Preview">
          <p style={{ ...muted, overflowWrap: "anywhere" }}>Import into <strong>{account.account_name}</strong></p>
          <p role="status" style={muted}>{preview.new_count} new · {preview.duplicate_count} duplicate</p>
          <button type="button" style={primary} disabled={busy || !preview.new_count} onClick={confirmImport}>
            {busy ? "Importing…" : "Import"}
          </button>
          <table aria-label="Statement preview" style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse", fontSize: 12 }}>
            <colgroup><col style={{ width: "24%" }} /><col /><col style={{ width: "26%" }} /><col style={{ width: "21%" }} /></colgroup>
            <thead style={{ color: "var(--text2)" }}>
              <tr>
                <th scope="col" style={{ ...cell, textAlign: "left" }}>Date</th>
                <th scope="col" style={{ ...cell, textAlign: "left" }}>Description</th>
                <th scope="col" style={{ ...cell, textAlign: "right" }}>Amount</th>
                <th scope="col" style={cell}>Duplicate</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row, index) => (
                <tr key={index}>
                  <td style={cell}>{row.date}</td>
                  <td style={cell}>{row.name}</td>
                  <td style={{ ...cell, textAlign: "right" }}>
                    <Money value={row.amount} style={{ fontSize: 12, whiteSpace: "normal" }} />
                  </td>
                  <td style={{ ...cell, textAlign: "center", color: "var(--text2)" }}>{row.duplicate ? "Yes" : "No"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
      {result && <p role="status" style={muted}>{result.imported} imported · {result.duplicate_count} {result.duplicate_count === 1 ? "duplicate" : "duplicates"} skipped</p>}
      {result?.rules_pending && <Banner text="Transactions were saved. Open Rules and choose Apply rules to finish categorizing them." />}
    </div>
  );
}
