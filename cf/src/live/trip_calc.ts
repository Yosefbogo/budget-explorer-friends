// Trip Mode keypad math (cf/src/live/TripPage.tsx). The amount is typed on the page's own
// keypad as an expression such as "20000+15000"; the amount saved is what it works out to.
// Pure functions only, so tests/trip_ui.test.mjs can check them.
//
// Rules: × and ÷ are done before + and −; a trailing operator is ignored ("20000+" = 20000);
// a leading − or a result below zero is not an amount (null); ÷ 0 is not an amount.

export type Op = "+" | "-" | "×" | "÷";
const OPS = "+-×÷";

export function isOp(k: string): k is Op {
  return k.length === 1 && OPS.includes(k);
}

// Current number being typed: the part after the last operator.
function currentNumber(expr: string): string {
  let i = expr.length;
  while (i > 0 && !isOp(expr[i - 1])) i--;
  return expr.slice(i);
}

// One keypad press. Keys: "0"-"9", "000", ".", "+", "-", "×", "÷", "back", "clear", "=".
export function calcPress(expr: string, key: string): string {
  if (key === "clear") return "";
  if (key === "back") return expr.slice(0, -1);
  if (key === "=") {
    const v = calcValue(expr);
    return v == null ? expr : plain(v);
  }
  if (isOp(key)) {
    if (!expr) return "";
    if (isOp(expr[expr.length - 1])) return expr.slice(0, -1) + key;
    if (expr.endsWith(".")) return expr.slice(0, -1) + key;
    return expr + key;
  }
  if (key === ".") {
    if (currentNumber(expr).includes(".")) return expr;
    if (!expr || isOp(expr[expr.length - 1])) return expr + "0.";
    return expr + ".";
  }
  if (key === "000") {
    const cur = currentNumber(expr);
    // Append all three zeros to a whole number or leave the expression alone.
    return /^[1-9]\d{0,7}$/.test(cur) ? expr + key : expr;
  }
  if (/^\d$/.test(key)) {
    const cur = currentNumber(expr);
    if (cur.replace(".", "").length >= 11) return expr;
    // No "007": a lone 0 is replaced by the next digit.
    if (cur === "0") return expr.slice(0, -1) + key;
    return expr + key;
  }
  return expr;
}

function plain(v: number): string {
  const r = Math.round(v * 100) / 100;
  return String(r);
}

// Works out the expression. null when it is empty, negative or not a number.
export function calcValue(expr: string): number | null {
  if (!expr) return 0;
  const tokens: (number | Op)[] = [];
  let num = "";
  for (const ch of expr) {
    if (isOp(ch)) {
      if (num === "" || num === ".") return null; // two operators in a row
      tokens.push(Number(num));
      tokens.push(ch);
      num = "";
    } else if (/[\d.]/.test(ch)) {
      num += ch;
    } else {
      return null;
    }
  }
  if (num !== "" && num !== ".") tokens.push(Number(num));
  else if (tokens.length && isOp(tokens[tokens.length - 1] as string)) tokens.pop(); // trailing operator
  if (!tokens.length) return 0;
  // × and ÷ first
  const rest: (number | Op)[] = [tokens[0]];
  for (let i = 1; i < tokens.length; i += 2) {
    const op = tokens[i] as Op;
    const b = tokens[i + 1] as number;
    if (op === "×" || op === "÷") {
      const a = rest[rest.length - 1] as number;
      if (op === "÷" && b === 0) return null;
      rest[rest.length - 1] = op === "×" ? a * b : a / b;
    } else {
      rest.push(op, b);
    }
  }
  let v = rest[0] as number;
  for (let i = 1; i < rest.length; i += 2) {
    const op = rest[i] as Op;
    const b = rest[i + 1] as number;
    v = op === "+" ? v + b : v - b;
  }
  if (!Number.isFinite(v) || v < 0) return null;
  return v;
}

// Does the expression use any operator (so the header can show "20000+15000 = 35000")?
export function hasMath(expr: string): boolean {
  return [...expr].some(isOp);
}

// The expression as shown, with thousands separators in each number.
export function calcDisplay(expr: string): string {
  return expr.replace(/-/g, "−").replace(/\d+(\.\d*)?/g, (m) => {
    const [whole, frac] = m.split(".");
    const w = Number(whole).toLocaleString("en-US");
    return frac === undefined ? w : w + "." + frac;
  });
}
