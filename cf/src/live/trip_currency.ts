// Trip Mode's local currency: each trip has one (Settings -> Trips), pesos when unset. The Trip
// page sets it for the trip on screen; the formatters and labels below read it. Only formatting
// and wording live here: every amount still comes from the server or from the owner's typing.

export const TRIP_LOCAL_CURRENCIES = ["COP", "EUR", "GBP", "MXN", "CAD", "ILS", "JPY", "CHF", "AUD", "BRL", "PEN", "ARS", "CLP", "DOP", "CRC", "THB", "INR", "TRY", "KRW", "VND", "IDR", "MAD", "ZAR", "NZD", "SEK", "NOK", "DKK", "PLN", "CZK", "HUF", "ISK", "AED", "EGP", "PHP", "TWD", "SGD", "HKD", "CNY"];
const WHOLE = ["COP", "JPY", "CLP", "KRW", "VND", "IDR", "ISK", "HUF", "TWD"];
// The word on buttons and labels ("Add pesos", "pesos per $"). Others use the code ("Add CAD").
const WORDS: Record<string, string> = {
  COP: "pesos", MXN: "pesos", ARS: "pesos", CLP: "pesos", DOP: "pesos", PHP: "pesos",
  EUR: "euros", GBP: "pounds", ILS: "shekels", JPY: "yen", BRL: "reais", PEN: "soles", THB: "baht",
  INR: "rupees", KRW: "won", ZAR: "rand", CRC: "colones", TRY: "lira", CHF: "francs", MAD: "dirhams",
};
const NAMES: Record<string, string> = {
  COP: "Colombian pesos", EUR: "Euros", GBP: "British pounds", MXN: "Mexican pesos", CAD: "Canadian dollars", ILS: "Israeli shekels",
  JPY: "Japanese yen", CHF: "Swiss francs", AUD: "Australian dollars", BRL: "Brazilian reais", PEN: "Peruvian soles", ARS: "Argentine pesos",
  CLP: "Chilean pesos", DOP: "Dominican pesos", CRC: "Costa Rican colones", THB: "Thai baht", INR: "Indian rupees", TRY: "Turkish lira",
  KRW: "Korean won", VND: "Vietnamese dong", IDR: "Indonesian rupiah", MAD: "Moroccan dirhams", ZAR: "South African rand",
  NZD: "New Zealand dollars", SEK: "Swedish kronor", NOK: "Norwegian kroner", DKK: "Danish kroner", PLN: "Polish zloty", CZK: "Czech koruna",
  HUF: "Hungarian forint", ISK: "Icelandic krona", AED: "UAE dirhams", EGP: "Egyptian pounds", PHP: "Philippine pesos", TWD: "Taiwan dollars",
  SGD: "Singapore dollars", HKD: "Hong Kong dollars", CNY: "Chinese yuan",
};

let local = "COP";

export function tripCurrencyOf(trip: { currency?: string } | null | undefined): string {
  const c = trip && typeof trip.currency === "string" ? trip.currency.toUpperCase() : "";
  return TRIP_LOCAL_CURRENCIES.includes(c) ? c : "COP";
}
export function setLocalCurrency(code: string | null | undefined) {
  const c = String(code || "").toUpperCase();
  local = TRIP_LOCAL_CURRENCIES.includes(c) ? c : "COP";
}
export function LOC(): string { return local; }
export function isWhole(code: string = local): boolean { return WHOLE.includes(code); }
export function roundLocal(n: number, code: string = local): number {
  return isWhole(code) ? Math.round(n) : Math.round(n * 100) / 100;
}
// "pesos", "euros", or the code itself.
export function localWord(code: string = local): string { return WORDS[code] || code; }
export function LocalWord(code: string = local): string { const w = localWord(code); return w === code ? w : w[0].toUpperCase() + w.slice(1); }
export function currencyName(code: string): string { return NAMES[code] ? NAMES[code] + " (" + code + ")" : code; }
// "COP 12,500" / "EUR 12.50" (no sign; callers add one).
export function fmtLocal(n: number, code: string = local): string {
  const v = Math.abs(Number(n) || 0);
  const whole = isWhole(code);
  return code + " " + v.toLocaleString("en-US", { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 });
}
// A rate in local units per dollar, as text: "3,950" for pesos, "0.9214" for euros.
export function fmtRate(r: number): string {
  return r >= 100 ? Math.round(r).toLocaleString("en-US") : r.toLocaleString("en-US", { maximumFractionDigits: 4 });
}
