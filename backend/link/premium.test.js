"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const P = require("./premium");

test("BOLTIV's share is exact to the kobo and never more than the payment", () => {
  assert.equal(P.feeFor(10000, 3), 300);
  assert.equal(P.feeFor(1234.56, 3), 37.04);          // 37.0368 rounds to 37.04
  assert.equal(P.feeFor(100, 3), 3);
  assert.equal(P.feeFor(0, 3), 0);
  assert.equal(P.feeFor(-5, 3), 0);
  assert.equal(P.feeFor(500, 0), 0);
  assert.equal(P.feeFor(500, 99), 250);                // capped at 50%
  assert.equal(P.feeFor(500, "abc"), 0);
});

test("premium is decided from premium_until at request time", () => {
  const now = new Date("2026-12-01T00:00:00Z");
  assert.equal(P.isPremium({ premium_until: "2026-12-02T00:00:00Z" }, now), true);
  assert.equal(P.isPremium({ premium_until: "2026-11-30T23:59:59Z" }, now), false);
  assert.equal(P.isPremium({ premium_until: null }, now), false);
  assert.equal(P.isPremium({}, now), false);
  assert.equal(P.isPremium(null, now), false);
});

test("bank account name must match the profile name (any word order)", () => {
  assert.equal(P.nameMatches("OKAFOR ADA JOHN", "Ada Okafor"), true);
  assert.equal(P.nameMatches("ADA OKAFOR", "Ada Okafor"), true);
  assert.equal(P.nameMatches("OKAFOR, ADA", "Ada Okafor"), true);
  assert.equal(P.nameMatches("ADA STORES LIMITED", "Ada Okafor"), false);   // only one shared word
  assert.equal(P.nameMatches("BELLO TUNDE", "Ada Okafor"), false);
  assert.equal(P.nameMatches("OKAFOR", "Okafor"), true);                     // single-word profile name
  assert.equal(P.nameMatches("", "Ada Okafor"), false);
  assert.equal(P.nameMatches("ADA OKAFOR", ""), false);
});

test("account numbers are masked", () => {
  assert.equal(P.maskAccount("0123456789"), "\u2022\u2022\u2022\u2022\u2022\u20226789");
  assert.equal(P.maskAccount("12"), "12");
});

test("only our own LNKPAY references are accepted", () => {
  assert.equal(P.isLinkTxRef(P.newTxRef()), true);
  assert.equal(P.isLinkTxRef("WALLET-123"), false);
  assert.equal(P.isLinkTxRef(""), false);
  assert.equal(P.isLinkTxRef(null), false);
  assert.equal(P.isLinkTxRef("LNKPAY-" + "X".repeat(80)), false);
  assert.notEqual(P.newTxRef(), P.newTxRef());
});

test("Flutterwave verification is checked against OUR payment row", () => {
  const pay = { tx_ref: "LNKPAY-A", amount: "5000.00" };
  const ok = { status: "successful", tx_ref: "LNKPAY-A", currency: "NGN", amount: 5000 };
  assert.equal(P.evaluateVerification(pay, ok).state, "paid");
  assert.equal(P.evaluateVerification(pay, { ...ok, amount: 5000.4 }).state, "paid");           // more is fine
  assert.equal(P.evaluateVerification(pay, { ...ok, amount: 4999 }).reason, "amount_mismatch");  // less is not
  assert.equal(P.evaluateVerification(pay, { ...ok, currency: "USD" }).reason, "currency_mismatch");
  assert.equal(P.evaluateVerification(pay, { ...ok, tx_ref: "LNKPAY-B" }).reason, "tx_ref_mismatch");
  assert.equal(P.evaluateVerification(pay, { ...ok, status: "failed" }).state, "failed");
  assert.equal(P.evaluateVerification(pay, { ...ok, status: "pending" }).state, "pending");
  assert.equal(P.evaluateVerification(pay, null).state, "pending");
  assert.equal(P.evaluateVerification(null, ok).state, "unknown");
});

/* ---------- settle(): paid exactly once, whichever of webhook / browser / sweep arrives first ---------- */
function harness({ flwData, order = { id: 7, paid: false }, payment = {} }) {
  const st = {
    pay: { tx_ref: "LNKPAY-T1", site_id: 3, order_id: 7, amount: "5000.00", fee: "150.00", status: "pending", ...payment },
    order: { ...order }, notes: [], flwCalls: 0,
  };
  const q = async (sql, args = []) => {
    const s = sql.replace(/\s+/g, " ");
    if (/^SELECT \* FROM link_order_payments WHERE tx_ref=\$1/.test(s)) return { rows: [{ ...st.pay }] };
    if (/^SELECT \* FROM link_orders WHERE id=\$1/.test(s)) return { rows: [{ ...st.order }] };
    if (/UPDATE link_order_payments SET status='duplicate'/.test(s)) { st.pay = { ...st.pay, status: "duplicate", flw_tx_id: args[1] }; return { rows: [{ ...st.pay }] }; }
    if (/UPDATE link_order_payments SET status='paid'/.test(s)) { st.pay = { ...st.pay, status: "paid", flw_tx_id: args[1] }; return { rows: [{ ...st.pay }] }; }
    if (/UPDATE link_order_payments SET status='failed'/.test(s)) { if (st.pay.status === "pending") st.pay = { ...st.pay, status: "failed", reason: args[1] }; return { rows: [] }; }
    if (/UPDATE link_orders SET paid=TRUE/.test(s)) { st.order.paid = true; return { rows: [] }; }
    if (/SELECT user_id,username FROM link_sites/.test(s)) return { rows: [{ user_id: "u1", username: "deekostore" }] };
    if (/SELECT c\.name FROM link_orders/.test(s)) return { rows: [{ name: "Chinedu" }] };
    return { rows: [] };
  };
  const ctx = {
    db: q, withTx: fn => fn({ query: q }), fail: (c, m) => { throw new Error(m); }, out: () => {}, body: async () => ({}), clean: v => String(v || "").trim(), send: () => {}, pubJson: () => {},
    addNotification: async (u, t, m, k) => { st.notes.push({ u, t, m, k }); }, addFinancialLedger: async () => {}, debit: async () => 0, checkPin: async () => "", idemRef: () => "X", cfg: async () => ({}), L: {},
    DOMAIN: "boltiv.ng", rateLimit: () => ({ allowed: true }), rateLimitedResponse: () => {}, ensureBase: async () => {}, getUser: async () => ({}), flwReady: () => true,
    flw: async () => { st.flwCalls++; return { success: true, data: { data: flwData } }; },
  };
  return { st, prem: P.createPremium(ctx) };
}
const good = { id: 99, status: "successful", tx_ref: "LNKPAY-T1", currency: "NGN", amount: 5000 };

test("a verified payment marks the order paid and tells the owner", async () => {
  const { st, prem } = harness({ flwData: good });
  const r = await prem.settle("LNKPAY-T1", "99");
  assert.equal(r.status, "paid"); assert.equal(st.order.paid, true); assert.equal(st.pay.status, "paid"); assert.equal(st.pay.flw_tx_id, "99");
  assert.equal(st.notes.length, 1); assert.equal(st.notes[0].t, "Payment received");
});

test("webhook then browser return: still paid once, one notification, no second Flutterwave call", async () => {
  const { st, prem } = harness({ flwData: good });
  await prem.settle("LNKPAY-T1", "99"); const calls = st.flwCalls;
  const again = await prem.settle("LNKPAY-T1", "99");
  assert.equal(again.status, "paid"); assert.equal(st.notes.length, 1); assert.equal(st.flwCalls, calls);
});

test("a short payment never marks the order paid", async () => {
  const { st, prem } = harness({ flwData: { ...good, amount: 100 } });
  const r = await prem.settle("LNKPAY-T1", "99");
  assert.equal(r.status, "failed"); assert.equal(r.reason, "amount_mismatch"); assert.equal(st.order.paid, false); assert.equal(st.notes.length, 0);
});

test("still pending at Flutterwave: nothing changes", async () => {
  const { st, prem } = harness({ flwData: { ...good, status: "pending" } });
  const r = await prem.settle("LNKPAY-T1"); assert.equal(r.status, "pending"); assert.equal(st.order.paid, false); assert.equal(st.pay.status, "pending");
});

test("a second payment for an already paid order is recorded as a duplicate, not double counted", async () => {
  const { st, prem } = harness({ flwData: good, order: { id: 7, paid: true } });
  const r = await prem.settle("LNKPAY-T1", "99");
  assert.equal(r.status, "paid"); assert.equal(st.pay.status, "duplicate"); assert.equal(st.notes[0].t, "Duplicate payment received");
});

test("references that are not ours are ignored and never reach Flutterwave", async () => {
  const { st, prem } = harness({ flwData: good });
  assert.equal((await prem.settle("WALLET-1")).status, "unknown"); assert.equal(st.flwCalls, 0);
  assert.deepEqual(await prem.onFlutterwave({ data: { tx_ref: "SOMETHING-ELSE" } }), { handled: false });
});

/* ---------- Premium is one plan that INCLUDES the website ---------- */
const LG = require("./logic");
const DAY = 86400000;
function buyHarness(site, { dupe = null } = {}) {
  const st = { debits: [], updates: [], payments: [], notes: [] };
  const q = async (sql, args = []) => {
    const s = sql.replace(/\s+/g, " ");
    if (/^SELECT \* FROM link_payments WHERE reference=\$1/.test(s)) return { rows: dupe ? [dupe] : [] };
    if (/^SELECT \* FROM link_sites WHERE id=\$1 AND user_id=\$2 FOR UPDATE/.test(s)) return { rows: site ? [{ ...site }] : [] };
    if (/^UPDATE link_sites SET premium_until=\$2,expires_at=\$3/.test(s)) { st.updates.push({ premiumUntil: args[1], expiresAt: args[2], paid: args[3] }); return { rows: [] }; }
    if (/^INSERT INTO link_payments/.test(s)) { const row = { reference: args[0], site_id: args[1], user_id: args[2], kind: "premium", days: args[3], amount: args[4], expires_at: args[5] }; st.payments.push(row); return { rows: [row] }; }
    return { rows: [] };
  };
  const ctx = {
    db: q, withTx: fn => fn({ query: q }), fail: (c, m, extra) => { const e = new Error(m); e.status = c; e.extra = extra; throw e; }, out: () => {}, body: async () => ({}), clean: v => String(v || "").trim(), send: () => {}, pubJson: () => {},
    addNotification: async (u, t, m) => { st.notes.push({ t, m }); }, addFinancialLedger: async () => {}, debit: async (c, uid, amount, ref) => { st.debits.push({ uid, amount, ref }); return 1000; },
    checkPin: async () => "", idemRef: (p, u, k) => p + ":" + u + ":" + k, cfg: async () => ({}), L: LG, DOMAIN: "boltiv.ng", rateLimit: () => ({ allowed: true }), rateLimitedResponse: () => {},
    ensureBase: async () => {}, getUser: async () => ({}), flwReady: () => true, flw: async () => ({}),
  };
  const P2 = P.createPremium(ctx);
  return { st, prem: P2 };
}
const SET = { premiumEnabled: true, premiumPrice: 5000, premiumDays: 100, premiumFeePct: 3 };

test("upgrading a Standard website: one \u20a65,000 charge, website AND Premium both get 100 days", async () => {
  const left = 20, site = { id: 1, user_id: "u1", username: "deekostore", status: "active", expires_at: new Date(Date.now() + left * DAY), premium_until: null };
  const { st, prem } = buyHarness(site);
  const t0 = Date.now();
  const r = await prem.__buy("u1", { siteId: 1, transactionPin: "1234", idempotencyKey: "k1", expectedAmount: 5000 }, SET);
  assert.equal(st.debits.length, 1); assert.equal(st.debits[0].amount, 5000);
  const u = st.updates[0], dPrem = (new Date(u.premiumUntil) - t0) / DAY, dSite = (new Date(u.expiresAt) - t0) / DAY;
  assert.ok(Math.abs(dPrem - 100) < 0.01, "premium = 100 days from now, got " + dPrem);
  assert.ok(Math.abs(dSite - (left + 100)) < 0.01, "website keeps its " + left + " days and gains 100, got " + dSite);
  assert.equal(u.paid, 5000); assert.equal(r.siteId, 1);
});

test("renewing an active Premium website adds 100 days to both, on top of what is left", async () => {
  const t0 = Date.now(), site = { id: 1, user_id: "u1", username: "deekostore", status: "active", expires_at: new Date(t0 + 30 * DAY), premium_until: new Date(t0 + 30 * DAY) };
  const { st, prem } = buyHarness(site);
  await prem.__buy("u1", { siteId: 1, transactionPin: "1234", idempotencyKey: "k2", expectedAmount: 5000 }, SET);
  const u = st.updates[0];
  assert.ok(Math.abs((new Date(u.premiumUntil) - t0) / DAY - 130) < 0.01); assert.ok(Math.abs((new Date(u.expiresAt) - t0) / DAY - 130) < 0.01);
});

test("a stale price, a suspended website and a repeated request never charge twice", async () => {
  const site = { id: 1, user_id: "u1", username: "x", status: "active", expires_at: new Date(Date.now() + DAY), premium_until: null };
  let h = buyHarness(site);
  await assert.rejects(() => h.prem.__buy("u1", { siteId: 1, idempotencyKey: "k3", expectedAmount: 8000 }, SET), /price changed/i); assert.equal(h.st.debits.length, 0);
  h = buyHarness({ ...site, status: "suspended" });
  await assert.rejects(() => h.prem.__buy("u1", { siteId: 1, idempotencyKey: "k4", expectedAmount: 5000 }, SET), /suspended/i); assert.equal(h.st.debits.length, 0);
  h = buyHarness(site, { dupe: { reference: "x", user_id: "u1", site_id: 1, amount: 5000, expires_at: new Date() } });
  const r = await h.prem.__buy("u1", { siteId: 1, idempotencyKey: "k5", expectedAmount: 5000 }, SET); assert.equal(r.already, true); assert.equal(h.st.debits.length, 0);
  await assert.rejects(() => buyHarness(site).prem.__buy("u1", { siteId: 1, idempotencyKey: "k6" }, { ...SET, premiumEnabled: false }), /not available/i);
});
