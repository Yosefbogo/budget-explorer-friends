// Trip Mode matching after every sync (rules and SQL in ../../shared/trip_matching.js, which
// the website Worker also uses). Links a card charge typed on the Trip page to the bank's row,
// and an ATM cash entry to its withdrawal, when one is clearly the match. Never runs before
// migration 0018 is in: tripMatchSchema answers false and nothing is written.
import { tripMatchRun, tripMatchMoveStatements, tripMatchSchema, tripMatchBatch } from "../../shared/trip_matching.js";

export async function matchTrips(env) {
  if (!env || !env.DB) return { ok: false, reason: "db-unbound" };
  return tripMatchRun(env.DB);
}

// A pending charge that posted under a new id: card matches, ATM cash links, the "not this one"
// list and the ATM Transfer undo record all follow it to the new id.
export async function moveTripLinks(env, posted) {
  const pairs = (posted || []).filter((t) => t && t.transaction_id && t.pending_transaction_id);
  if (!pairs.length || !env || !env.DB || !(await tripMatchSchema(env.DB))) return 0;
  const statements = pairs.flatMap((t) => tripMatchMoveStatements(String(t.transaction_id).slice(0, 128), String(t.pending_transaction_id).slice(0, 128)));
  await tripMatchBatch(env.DB, statements);
  return pairs.length;
}
