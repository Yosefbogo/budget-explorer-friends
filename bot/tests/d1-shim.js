import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";

// A small D1-shaped wrapper around Node's SQLite, which is the same engine D1 uses.
// It applies the real migrations from the repository's single migrations/ folder (shared
// with the website). `through` stops after that file, to model an older database.
export function openTestDb({ through } = {}) {
  const raw = new DatabaseSync(":memory:");
  raw.exec("PRAGMA foreign_keys = ON");
  const dir = new URL("../../migrations/", import.meta.url);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .filter((name) => !through || name <= through);
  for (const name of files) raw.exec(readFileSync(new URL(name, dir), "utf8"));

  // D1 rejects a statement with more than 100 bound values ("too many SQL variables").
  // Node's SQLite allows far more, so enforce D1's limit here or such bugs only show in production.
  function checkArgs(sql, args) {
    if ((args || []).length > 100) throw new Error("D1_ERROR: too many SQL variables (" + args.length + " > 100): " + sql.slice(0, 80));
  }
  function execRun(sql, args) {
    checkArgs(sql, args);
    const info = raw.prepare(sql).run(...(args || []));
    return {
      success: true,
      meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) },
      results: [],
    };
  }
  function execAll(sql, args) {
    checkArgs(sql, args);
    const rows = raw.prepare(sql).all(...(args || []));
    return { success: true, results: rows.map((row) => ({ ...row })) };
  }
  function execFirst(sql, args) {
    checkArgs(sql, args);
    const row = raw.prepare(sql).get(...(args || []));
    return row ? { ...row } : null;
  }
  function statement(sql) {
    return {
      bind(...args) {
        return {
          sql,
          args,
          run: () => Promise.resolve().then(() => execRun(sql, args)),
          all: () => Promise.resolve().then(() => execAll(sql, args)),
          first: () => Promise.resolve().then(() => execFirst(sql, args)),
        };
      },
      run(...args) {
        return Promise.resolve().then(() => execRun(sql, args));
      },
      all(...args) {
        return Promise.resolve().then(() => execAll(sql, args));
      },
      first(...args) {
        return Promise.resolve().then(() => execFirst(sql, args));
      },
    };
  }
  return {
    prepare: statement,
    async batch(statements) {
      raw.exec("BEGIN");
      try {
        const out = statements.map((stmt) => execRun(stmt.sql, stmt.args));
        raw.exec("COMMIT");
        return out;
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
    async exec(sql) {
      raw.exec(sql);
      return { success: true };
    },
  };
}
