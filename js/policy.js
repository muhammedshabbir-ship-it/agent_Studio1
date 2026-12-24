// Payout policy: one set of rules shared by the app (browser) and the vault service (Node).
// All amounts are integer minor units (cents). Never floating point.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Policy = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const DEFAULTS = {
    reserveFloorCents: 0,        // this much must always stay in the vault
    reserveCeilingCents: 0,      // 0 = no ceiling. Inbound money above it is flagged for a sweep
    perTxCapCents: 0,            // 0 = none
    dailyCapCents: 0             // rolling 24 hours, 0 = none
  };
  const isInt = n => Number.isSafeInteger(n);

  // balance: confirmed money in the vault. holds: amounts locked for payouts not yet settled.
  function headroom(s, p) {
    const spendable = Math.max(0, s.balance - s.holds - p.reserveFloorCents);
    const dailyLeft = p.dailyCapCents ? Math.max(0, p.dailyCapCents - s.spent24h) : null;
    const txCap = p.perTxCapCents || null;
    let max = spendable;
    if (dailyLeft !== null) max = Math.min(max, dailyLeft);
    if (txCap !== null) max = Math.min(max, txCap);
    return { spendable, dailyLeft, txCap, maxSpendableNow: max, ceilingRoom: p.reserveCeilingCents ? Math.max(0, p.reserveCeilingCents - s.balance) : null, overCeiling: p.reserveCeilingCents ? Math.max(0, s.balance - p.reserveCeilingCents) : 0 };
  }

  // s = { balance, holds, spent24h, frozen }, p = policy, req = { amount, recipient?: { allowed, maxSingleCents } , requireAllowlist }
  function evaluate(s, p, req) {
    p = { ...DEFAULTS, ...p };
    const h = headroom(s, p), a = req.amount;
    const out = { ok: false, code: "", message: "", requestedCents: a, maxSpendableNow: h.maxSpendableNow, spendableHeadroomCents: h.spendable, reserveFloorCents: p.reserveFloorCents, dailyRemainingCents: h.dailyLeft, requiresApproval: false, projectedBalanceAfter: s.balance - a, headroomAfter: Math.max(0, h.spendable - a) };
    const fail = (code, message) => { out.code = code; out.message = message; return out; };
    if (!isInt(a) || a <= 0) return fail("BAD_AMOUNT", "Amount must be a positive whole number of cents.");
    if (s.frozen) return fail("VAULT_FROZEN", "The vault is frozen. Only the owner can unfreeze it.");
    if (req.requireAllowlist && !(req.recipient && req.recipient.allowed)) return fail("RECIPIENT_NOT_ALLOWED", "This destination is not on the allowlist.");
    if (req.recipient && req.recipient.maxSingleCents && a > req.recipient.maxSingleCents) return fail("RECIPIENT_CAP_EXCEEDED", `This recipient may receive at most ${req.recipient.maxSingleCents} cents in one payment.`);
    if (p.perTxCapCents && a > p.perTxCapCents) return fail("PER_TX_CAP_EXCEEDED", `One payment may not exceed ${p.perTxCapCents} cents.`);
    // Splitting one large payment into several small ones to get under a limit is blocked, not just flagged.
    const rr = req.recipientRecent, sc = req.structuringCount;
    if (p.perTxCapCents && rr && sc && rr.count + 1 >= sc && rr.sum + a > p.perTxCapCents) return fail("STRUCTURING_SUSPECTED", `${rr.count + 1} payments to this recipient within 24 hours add up to more than the single-payment limit (${p.perTxCapCents} cents). This pattern is blocked. The owner must review it.`);
    if (a > h.spendable) return fail("RESERVE_FLOOR_BREACH", `This would take the vault below its reserve floor. You can send at most ${h.spendable} cents right now.`);
    if (p.dailyCapCents && s.spent24h + a > p.dailyCapCents) return fail("DAILY_CAP_EXCEEDED", `The rolling 24-hour limit would be exceeded. ${h.dailyLeft} cents are left today.`);
    out.ok = true; out.code = "OK"; out.message = "Within all limits.";
    out.requiresApproval = true;
    return out;
  }

  const cents = v => { const s = String(v).trim(); if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error("Use a number with at most 2 decimals."); return Math.round(parseFloat(s) * 100); };
  return { DEFAULTS, headroom, evaluate, cents };
});
