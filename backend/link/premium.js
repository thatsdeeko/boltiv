"use strict";
/* BOLTIV Link Premium: customers pay on a Link website through Flutterwave and the money settles STRAIGHT TO THE OWNER'S BANK
   (a Flutterwave sub-account per owner). BOLTIV never holds the funds: its share (default 3%) is taken as a split charge at checkout.
   Rules (same spirit as link/index.js):
   - The amount to pay is ALWAYS read from the order in the database; nothing the browser sends is trusted for money.
   - A payment is only marked paid after Flutterwave's own verify API confirms status, tx_ref, currency and amount.
   - Webhook, browser return and the periodic reconcile all go through ONE settle() function, so they can never double-count.
   - Everything here is additive (new tables / one new column). Premium and payments sit behind the admin switch link_premium_enabled (default OFF).
   - Premium is per website (premium_until). The payout bank account is per owner. Premium sites keep working exactly like free sites if
     payments are switched off: orders can still be marked paid by hand. */
const crypto = require("node:crypto");

const TXREF_PREFIX = "LNKPAY-";
const MIN_PAY = 100; // naira: below this Flutterwave checkout is not worth offering
const BANK_CACHE_MS = 6 * 3600 * 1000;

/* ---------- pure helpers (unit tested) ---------- */
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
/* BOLTIV's share of a payment, in naira, to the kobo. pct is a PERCENT (3 = 3%). Never more than the payment itself. */
function feeFor(amount, pct) {
  const a = Number(amount), p = Math.min(50, Math.max(0, Number(pct) || 0));
  if (!(a > 0)) return 0;
  return Math.min(round2(a), Math.round(a * p) / 100);
}
const isPremium = (site, now) => !!(site && site.premium_until && new Date(site.premium_until) > (now || new Date()));
const tokens = s => String(s || "").toUpperCase().replace(/[^A-Z\s]/g, " ").split(/\s+/).filter(t => t.length >= 2);
/* Bank account names come back as "SURNAME FIRST MIDDLE" while profiles are "First Surname", so compare word sets, not order.
   Needs two shared words (or all of them when the profile name has fewer than two). */
function nameMatches(accountName, profileName) {
  const a = new Set(tokens(accountName)), p = [...new Set(tokens(profileName))];
  if (!a.size || !p.length) return false;
  const shared = p.filter(t => a.has(t)).length;
  return shared >= Math.min(2, p.length);
}
const maskAccount = n => { const s = String(n || ""); return s.length > 4 ? "\u2022\u2022\u2022\u2022\u2022\u2022" + s.slice(-4) : s; };
/* Decides what Flutterwave's verify response means for one of OUR payment rows. */
function evaluateVerification(pay, data) {
  if (!pay) return { state: "unknown", reason: "no_payment" };
  if (!data || typeof data !== "object") return { state: "pending", reason: "no_data" };
  const st = String(data.status || "").toLowerCase();
  if (st === "successful" || st === "completed") {
    if (String(data.tx_ref || "") !== String(pay.tx_ref)) return { state: "failed", reason: "tx_ref_mismatch" };
    if (String(data.currency || "").toUpperCase() !== "NGN") return { state: "failed", reason: "currency_mismatch" };
    if (!(Number(data.amount) + 0.001 >= Number(pay.amount))) return { state: "failed", reason: "amount_mismatch" };
    return { state: "paid", reason: "" };
  }
  if (st === "failed" || st === "cancelled" || st === "canceled") return { state: "failed", reason: st };
  return { state: "pending", reason: st || "unknown" };
}
const newTxRef = () => TXREF_PREFIX + Date.now().toString(36).toUpperCase() + crypto.randomBytes(6).toString("hex").toUpperCase();
const isLinkTxRef = v => typeof v === "string" && v.startsWith(TXREF_PREFIX) && v.length <= 64;

function createPremium(ctx) {
  const { db, withTx, fail, out: outRaw, body, clean, send, pubJson, addNotification, addFinancialLedger, debit, checkPin, idemRef, cfg, L,
    DOMAIN, rateLimit, rateLimitedResponse, flw, flwReady, getUser, ensureBase } = ctx;
  const out = (res, data) => { outRaw(res, data); return true; };
  let ready = null;
  function ensureTables() {
    if (!ready) ready = (async () => {
      await ensureBase(); // link_sites must exist first
      await db(`ALTER TABLE link_sites ADD COLUMN IF NOT EXISTS premium_until TIMESTAMPTZ`);
      await db(`CREATE TABLE IF NOT EXISTS link_payout_accounts(user_id TEXT PRIMARY KEY,bank_code TEXT NOT NULL,bank_name TEXT NOT NULL DEFAULT '',account_number TEXT NOT NULL,account_name TEXT NOT NULL,
        flw_subaccount_id TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await db(`CREATE TABLE IF NOT EXISTS link_order_payments(id BIGSERIAL PRIMARY KEY,tx_ref TEXT UNIQUE NOT NULL,site_id BIGINT NOT NULL,order_id BIGINT NOT NULL,amount NUMERIC(14,2) NOT NULL,fee NUMERIC(14,2) NOT NULL DEFAULT 0,
        fee_pct NUMERIC(6,3) NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'pending',reason TEXT NOT NULL DEFAULT '',flw_tx_id TEXT,subaccount_id TEXT NOT NULL DEFAULT '',customer_email TEXT NOT NULL DEFAULT '',
        paid_at TIMESTAMPTZ,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      await db(`ALTER TABLE link_order_payments ADD COLUMN IF NOT EXISTS method TEXT NOT NULL DEFAULT ''`);
      await db(`CREATE INDEX IF NOT EXISTS link_order_payments_site ON link_order_payments(site_id,id DESC)`);
      await db(`CREATE INDEX IF NOT EXISTS link_order_payments_order ON link_order_payments(order_id)`);
      await db(`CREATE INDEX IF NOT EXISTS link_order_payments_pending ON link_order_payments(status,created_at) WHERE status='pending'`);
      /* financial records are never deleted (same protection as sites and usernames) */
      await db(`CREATE OR REPLACE FUNCTION link_pay_block_delete() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'link payment records cannot be deleted'; END $$ LANGUAGE plpgsql`);
      await db(`DROP TRIGGER IF EXISTS link_order_payments_no_delete ON link_order_payments`);
      await db(`CREATE TRIGGER link_order_payments_no_delete BEFORE DELETE ON link_order_payments FOR EACH ROW EXECUTE FUNCTION link_pay_block_delete()`);
    })().catch(e => { ready = null; throw e; });
    return ready;
  }

  const payoutOf = async uid => (await db(`SELECT * FROM link_payout_accounts WHERE user_id=$1 AND status='active'`, [uid])).rows[0] || null;
  const publicPayout = p => (p ? { bankName: p.bank_name, accountName: p.account_name, account: maskAccount(p.account_number), since: p.updated_at } : null);

  /* ---------- banks, account lookup, payout account ---------- */
  let bankCache = { at: 0, list: [] };
  async function banks() {
    if (bankCache.list.length && Date.now() - bankCache.at < BANK_CACHE_MS) return bankCache.list;
    const r = await flw("/banks/NG");
    const rows = r.success && Array.isArray(r.data && r.data.data) ? r.data.data : [];
    const list = rows.filter(b => b && b.code && b.name).map(b => ({ code: String(b.code), name: String(b.name) })).sort((a, b) => a.name.localeCompare(b.name));
    if (!list.length) fail(502, "Could not load the list of banks. Please try again shortly.");
    bankCache = { at: Date.now(), list };
    return list;
  }
  async function resolveAccount(bankCode, accountNumber) {
    const code = String(bankCode || "").replace(/[^0-9A-Za-z]/g, "").slice(0, 12), num = String(accountNumber || "").replace(/\D/g, "");
    if (!code) fail(400, "Please choose your bank.");
    if (num.length !== 10) fail(400, "Account number must be 10 digits.");
    const bank = (await banks()).find(b => b.code === code); if (!bank) fail(400, "Please choose your bank from the list.");
    const r = await flw("/accounts/resolve", { method: "POST", body: JSON.stringify({ account_number: num, account_bank: code }) });
    const name = clean(r.success && r.data && r.data.data && r.data.data.account_name);
    if (!name) fail(400, "We could not find that account. Check the bank and account number.");
    return { bankCode: code, bankName: bank.name, accountNumber: num, accountName: name };
  }
  async function savePayoutAccount(uid, b, settings) {
    const acc = await resolveAccount(b.bankCode, b.accountNumber);
    const u = (await getUser(uid)) || {};
    if (settings.premiumNameMatch && !nameMatches(acc.accountName, u.name)) {
      fail(400, "The account name (" + acc.accountName + ") must match the name on your BOLTIV account. Contact BOLTIV support if you need to use a business account.", { code: "name_mismatch" });
    }
    if (!u.email) fail(400, "Please add an email address to your BOLTIV account first.");
    const r = await flw("/subaccounts", { method: "POST", body: JSON.stringify({
      account_bank: acc.bankCode, account_number: acc.accountNumber, business_name: acc.accountName.slice(0, 80), business_email: u.email,
      business_mobile: String(u.phone || "").replace(/\D/g, "") || "08000000000", country: "NG", split_type: "percentage", split_value: round2(settings.premiumFeePct / 100) /* overridden per checkout */ }) });
    const d = r.data && r.data.data;
    const sub = clean(d && (d.subaccount_id || d.id));
    if (!r.success || !sub) { console.error("LINK PAYOUT SUBACCOUNT:", JSON.stringify(r.data || r.message || {}).slice(0, 300)); fail(502, "We could not set up your payout account right now. Please try again shortly."); }
    await db(`INSERT INTO link_payout_accounts(user_id,bank_code,bank_name,account_number,account_name,flw_subaccount_id,status) VALUES($1,$2,$3,$4,$5,$6,'active')
      ON CONFLICT(user_id) DO UPDATE SET bank_code=EXCLUDED.bank_code,bank_name=EXCLUDED.bank_name,account_number=EXCLUDED.account_number,account_name=EXCLUDED.account_name,flw_subaccount_id=EXCLUDED.flw_subaccount_id,status='active',updated_at=NOW()`,
    [uid, acc.bankCode, acc.bankName, acc.accountNumber, acc.accountName, sub]);
    try { await addNotification(uid, "Payout account saved", `Payments on your websites will settle to ${acc.bankName} ${maskAccount(acc.accountNumber)} (${acc.accountName}). If this was not you, contact BOLTIV support now.`, "info"); } catch {}
    return acc;
  }

  /* ---------- upgrade a website to Premium (wallet, PIN, idempotent, ledgered; same pattern as renew) ---------- */
  async function buyPremium(uid, b, settings) {
    if (!settings.premiumEnabled) fail(403, "BOLTIV Link Premium is not available right now.");
    const pinErr = await checkPin(uid, b.transactionPin); if (pinErr) fail(400, pinErr);
    if (b.expectedAmount !== undefined && Math.abs(Number(b.expectedAmount) - settings.premiumPrice) > 0.001) fail(409, "The price changed. Please review the new amount.", { code: "price_changed", price: settings.premiumPrice });
    const ref = idemRef("LNKPR", uid, clean(b.idempotencyKey).slice(0, 80));
    const result = await withTx(async c => {
      const dupe = (await c.query(`SELECT * FROM link_payments WHERE reference=$1`, [ref])).rows[0];
      if (dupe) { if (dupe.user_id !== uid) fail(409, "Duplicate request."); return { already: true, pay: dupe }; }
      const s = (await c.query(`SELECT * FROM link_sites WHERE id=$1 AND user_id=$2 FOR UPDATE`, [Number(b.siteId) || 0, uid])).rows[0]; if (!s) fail(404, "Website not found.");
      if (s.status === "suspended") fail(403, "This website is suspended. Contact BOLTIV support.");
      /* Premium is a plan that INCLUDES the website: one payment extends both the website and its Premium period by the same days */
      const now = new Date(), base = isPremium(s, now) ? new Date(s.premium_until) : now;
      const until = new Date(base.getTime() + settings.premiumDays * 86400000), exp = L.renewedExpiry(s.expires_at, now, settings.premiumDays);
      const balance = await debit(c, uid, settings.premiumPrice, ref, `BOLTIV Link Premium (${s.username}.${DOMAIN}, ${settings.premiumDays} days)`, { site_id: Number(s.id), days: settings.premiumDays, kind: "premium" });
      await c.query(`UPDATE link_sites SET premium_until=$2,expires_at=$3,status='active',paid_total=paid_total+$4,updated_at=NOW() WHERE id=$1`, [s.id, until, exp, settings.premiumPrice]);
      const p = (await c.query(`INSERT INTO link_payments(reference,site_id,user_id,kind,days,amount,starts_at,expires_at) VALUES($1,$2,$3,'premium',$4,$5,NOW(),$6) RETURNING *`, [ref, s.id, uid, settings.premiumDays, settings.premiumPrice, exp])).rows[0];
      return { pay: p, balance, username: s.username, siteId: Number(s.id), until, exp };
    });
    if (!result.already) { try { await addNotification(uid, "Premium is active", `${result.username}.${DOMAIN} is on Premium until ${new Date(result.until).toDateString()} and can accept customer payments. Add your payout bank account if you have not yet.`, "success"); } catch {} }
    return result;
  }

  /* ---------- customer checkout ---------- */
  async function canPay(site, settings) {
    settings = settings || await cfg();
    if (!settings.premiumEnabled || !flwReady()) return { ok: false, reason: "off" };
    if (!isPremium(site)) return { ok: false, reason: "not_premium" };
    const p = await payoutOf(site.user_id); if (!p) return { ok: false, reason: "no_payout" };
    return { ok: true, payout: p, settings };
  }
  async function startPay(req, res, site, b) {
    const rl = rateLimit(req, "link-checkout", 20, 600000); if (!rl.allowed) return rateLimitedResponse(res, rl);
    await ensureTables();
    const code = String(b.code || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);
    const o = code ? (await db(`SELECT o.id,o.total,o.paid,o.status,o.created_at,c.name,c.email,c.phone FROM link_orders o JOIN link_contacts c ON c.id=o.contact_id WHERE o.site_id=$1 AND o.code=$2`, [site.id, code])).rows[0] : null;
    if (!o) return pubJson(res, 404, { success: false, message: "We could not find that order." });
    if (o.paid) return pubJson(res, 400, { success: false, message: "This order is already paid. Thank you!" });
    if (o.status === "cancelled") return pubJson(res, 400, { success: false, message: "This order was cancelled." });
    if (Date.now() - new Date(o.created_at).getTime() > 7 * 86400000) return pubJson(res, 400, { success: false, message: "This order is too old to pay online. Please place a new order." });
    const amount = round2(o.total);
    if (amount < MIN_PAY) return pubJson(res, 400, { success: false, message: "Online payment starts from \u20a6" + MIN_PAY + ". Please arrange payment with the seller." });
    const gate = await canPay(site); if (!gate.ok) return pubJson(res, 409, { success: false, message: "Online payment is not available on this website right now. Please arrange payment with the seller." });
    const fee = feeFor(amount, gate.settings.premiumFeePct);
    const txRef = newTxRef(), email = clean(o.email) || `pay+${code.toLowerCase()}@boltiv.ng`;
    await db(`INSERT INTO link_order_payments(tx_ref,site_id,order_id,amount,fee,fee_pct,subaccount_id,customer_email) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [txRef, site.id, o.id, amount, fee, gate.settings.premiumFeePct, gate.payout.flw_subaccount_id, email]);
    const brand = clean(site.draft && site.draft.brand && site.draft.brand.name) || site.username;
    const r = await flw("/payments", { method: "POST", body: JSON.stringify({
      tx_ref: txRef, amount, currency: "NGN", redirect_url: `https://${site.username}.${DOMAIN}/?lp=1`,
      customer: { email, name: clean(o.name).slice(0, 80) || "Customer", phonenumber: String(o.phone || "").replace(/\D/g, "").slice(0, 15) },
      customizations: { title: brand.slice(0, 40), description: "Order " + code },
      meta: { site_id: String(site.id), order_code: code },
      subaccounts: [{ id: gate.payout.flw_subaccount_id, transaction_charge_type: "flat", transaction_charge: fee }] }) });
    const link = r.data && r.data.data && r.data.data.link;
    if (!r.success || !link) {
      await db(`UPDATE link_order_payments SET status='failed',reason='init_failed',updated_at=NOW() WHERE tx_ref=$1`, [txRef]);
      console.error("LINK CHECKOUT INIT:", JSON.stringify(r.data || r.message || {}).slice(0, 300));
      return pubJson(res, 502, { success: false, message: "We could not start the payment. Please try again, or arrange payment with the seller." });
    }
    return pubJson(res, 200, { success: true, link, amount });
  }

  /* ONE place decides "paid". Called by the webhook, the browser return and the reconcile sweep. Safe to call any number of times. */
  async function settle(txRef, flwId) {
    if (!isLinkTxRef(txRef)) return { status: "unknown" };
    await ensureTables();
    const pay = (await db(`SELECT * FROM link_order_payments WHERE tx_ref=$1`, [txRef])).rows[0];
    if (!pay) return { status: "unknown" };
    if (pay.status === "paid") return { status: "paid", payment: pay };
    if (pay.status === "duplicate") return { status: "paid", payment: pay };
    const r = /^\d{1,20}$/.test(String(flwId || "")) ? await flw(`/transactions/${encodeURIComponent(String(flwId))}/verify`) : await flw(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(txRef)}`);
    const data = r.success && r.data ? r.data.data : null;
    const ev = evaluateVerification(pay, data);
    if (ev.state === "pending" || ev.state === "unknown") return { status: "pending", payment: pay };
    if (ev.state === "failed") {
      await db(`UPDATE link_order_payments SET status='failed',reason=$2,updated_at=NOW() WHERE tx_ref=$1 AND status='pending'`, [txRef, ev.reason]);
      if (ev.reason.endsWith("_mismatch")) console.error("LINK PAYMENT MISMATCH:", txRef, ev.reason);
      return { status: "failed", reason: ev.reason, payment: pay };
    }
    const done = await withTx(async c => {
      const p = (await c.query(`SELECT * FROM link_order_payments WHERE tx_ref=$1 FOR UPDATE`, [txRef])).rows[0];
      if (p.status === "paid" || p.status === "duplicate") return { already: true, payment: p };
      const o = (await c.query(`SELECT * FROM link_orders WHERE id=$1 FOR UPDATE`, [p.order_id])).rows[0];
      if (o.paid) { /* a second payment landed for an order that is already paid: record it so it can be refunded, never double-mark */
        const d = (await c.query(`UPDATE link_order_payments SET status='duplicate',flw_tx_id=$2,method=$3,paid_at=NOW(),reason='order_already_paid',updated_at=NOW() WHERE tx_ref=$1 RETURNING *`, [txRef, String(data.id || ""), String(data.payment_type || "").slice(0, 30)])).rows[0];
        return { payment: d, duplicate: true, order: o };
      }
      const d = (await c.query(`UPDATE link_order_payments SET status='paid',flw_tx_id=$2,method=$3,paid_at=NOW(),reason='',updated_at=NOW() WHERE tx_ref=$1 RETURNING *`, [txRef, String(data.id || ""), String(data.payment_type || "").slice(0, 30)])).rows[0];
      await c.query(`UPDATE link_orders SET paid=TRUE,updated_at=NOW() WHERE id=$1`, [o.id]);
      return { payment: d, order: o };
    });
    if (!done.already) {
      try {
        const site = (await db(`SELECT user_id,username FROM link_sites WHERE id=$1`, [done.payment.site_id])).rows[0];
        const who = (await db(`SELECT c.name FROM link_orders o JOIN link_contacts c ON c.id=o.contact_id WHERE o.id=$1`, [done.payment.order_id])).rows[0];
        if (site) await addNotification(site.user_id, done.duplicate ? "Duplicate payment received" : "Payment received",
          done.duplicate ? `A second payment of \u20a6${Number(done.payment.amount).toLocaleString("en-NG")} arrived for an order that was already paid on ${site.username}.${DOMAIN}. You may need to refund the customer.`
            : `${(who && who.name) || "A customer"} paid \u20a6${Number(done.payment.amount).toLocaleString("en-NG")} on ${site.username}.${DOMAIN}. It settles to your bank account through Flutterwave.`, done.duplicate ? "warning" : "success");
      } catch {}
    }
    return { status: "paid", payment: done.payment };
  }
  async function verifyPay(req, res, site, b) {
    const rl = rateLimit(req, "link-payverify", 30, 600000); if (!rl.allowed) return rateLimitedResponse(res, rl);
    const txRef = String(b.tx_ref || ""); if (!isLinkTxRef(txRef)) return pubJson(res, 400, { success: false, message: "Unknown payment." });
    await ensureTables();
    const own = (await db(`SELECT p.tx_ref,o.code,o.total FROM link_order_payments p JOIN link_orders o ON o.id=p.order_id WHERE p.tx_ref=$1 AND p.site_id=$2`, [txRef, site.id])).rows[0];
    if (!own) return pubJson(res, 404, { success: false, message: "Unknown payment." });
    const r = await settle(txRef, b.transaction_id);
    return pubJson(res, 200, { success: true, status: r.status, code: own.code, total: Number(own.total) });
  }
  async function onFlutterwave(payload) {
    const d = payload && payload.data ? payload.data : {};
    if (!isLinkTxRef(String(d.tx_ref || ""))) return { handled: false };
    const r = await settle(String(d.tx_ref), d.id);
    return { handled: true, status: r.status };
  }
  /* webhooks can be missed and customers close the tab: re-check anything still pending (called from the existing 30 minute sweep) */
  async function reconcile() {
    if (!flwReady()) return;
    await ensureTables();
    const rows = (await db(`SELECT tx_ref,created_at FROM link_order_payments WHERE status='pending' AND created_at<NOW()-interval '3 minutes' ORDER BY id LIMIT 40`)).rows;
    for (const p of rows) {
      try {
        const r = await settle(p.tx_ref);
        if (r.status === "pending" && Date.now() - new Date(p.created_at).getTime() > 36 * 3600 * 1000) await db(`UPDATE link_order_payments SET status='expired',updated_at=NOW() WHERE tx_ref=$1 AND status='pending'`, [p.tx_ref]);
      } catch (e) { console.error("LINK RECONCILE", p.tx_ref, e && e.message); }
    }
  }

  /* ---------- owner API (signed in) ---------- */
  async function ownerRoute(req, res, path, M, uid, settings, q) {
    if (!path.startsWith("/api/link/premium") && !path.startsWith("/api/link/payout") && path !== "/api/link/banks" && path !== "/api/link/payments") return false;
    await ensureTables();
    if (M === "GET" && path === "/api/link/premium") {
      return out(res, { premium: { enabled: settings.premiumEnabled, price: settings.premiumPrice, days: settings.premiumDays, feePct: settings.premiumFeePct, ready: flwReady() }, payout: publicPayout(await payoutOf(uid)) });
    }
    if (M === "POST" && path === "/api/link/premium/buy") {
      const rl = rateLimit(req, "link-premium:" + uid, 10, 600000); if (!rl.allowed) return rateLimitedResponse(res, rl);
      const b = await body(req), r = await buyPremium(uid, b, settings);
      return out(res, { already: !!r.already, message: r.already ? "This payment was already processed." : "Premium is active.", siteId: r.siteId ?? Number(r.pay.site_id), premiumUntil: r.until || null, expiresAt: r.pay.expires_at, balance: r.balance ?? null });
    }
    if (M === "GET" && path === "/api/link/banks") { if (!flwReady()) fail(503, "Payments are not available right now."); return out(res, { banks: await banks() }); }
    if (M === "POST" && path === "/api/link/payout/resolve") {
      const rl = rateLimit(req, "link-resolve:" + uid, 15, 600000); if (!rl.allowed) return rateLimitedResponse(res, rl);
      if (!flwReady()) fail(503, "Payments are not available right now.");
      const b = await body(req), acc = await resolveAccount(b.bankCode, b.accountNumber); return out(res, { accountName: acc.accountName, bankName: acc.bankName });
    }
    if (M === "POST" && path === "/api/link/payout") {
      const rl = rateLimit(req, "link-payout:" + uid, 6, 3600000); if (!rl.allowed) return rateLimitedResponse(res, rl);
      if (!settings.premiumEnabled) fail(403, "BOLTIV Link Premium is not available right now.");
      if (!flwReady()) fail(503, "Payments are not available right now.");
      const b = await body(req), pinErr = await checkPin(uid, b.transactionPin); if (pinErr) fail(400, pinErr);
      const has = (await db(`SELECT 1 FROM link_sites WHERE user_id=$1 AND premium_until>NOW() LIMIT 1`, [uid])).rows.length;
      if (!has) fail(403, "Upgrade a website to Premium first, then add your payout account.", { code: "not_premium" });
      const acc = await savePayoutAccount(uid, b, settings);
      return out(res, { message: "Payout account saved.", payout: publicPayout(await payoutOf(uid)), accountName: acc.accountName });
    }
    if (M === "GET" && path === "/api/link/payments") {
      const id = Number(q.get("id")) || 0, site = (await db(`SELECT id FROM link_sites WHERE id=$1 AND user_id=$2`, [id, uid])).rows[0]; if (!site) fail(404, "Website not found.");
      const days = Math.min(3650, Math.max(0, Number(q.get("days")) || 0)), status = ["paid", "pending", "duplicate"].includes(q.get("status")) ? q.get("status") : "";
      const term = clean(q.get("q")).slice(0, 60).replace(/[%_\\]/g, ""), limit = Math.min(500, Math.max(1, Number(q.get("limit")) || 100));
      const when = "COALESCE(p.paid_at,p.created_at)", args = [site.id];
      let where = "p.site_id=$1 AND p.status IN ('paid','pending','duplicate')";
      if (days) { args.push(days); where += ` AND ${when}>NOW()-($${args.length}::text||' days')::interval`; }
      const periodArgs = args.slice(), periodWhere = where;
      if (status) { args.push(status); where += ` AND p.status=$${args.length}`; }
      if (term) { args.push("%" + term + "%"); where += ` AND (c.name ILIKE $${args.length} OR o.code ILIKE $${args.length} OR c.phone ILIKE $${args.length} OR c.email ILIKE $${args.length})`; }
      args.push(limit);
      let rows, tot, sr;
      try {
        [rows, tot, sr] = await Promise.all([
          db(`SELECT p.id,p.tx_ref,p.amount,p.fee,p.status,p.method,p.paid_at,p.created_at,o.id order_id,o.code,c.name,c.phone,c.email FROM link_order_payments p JOIN link_orders o ON o.id=p.order_id JOIN link_contacts c ON c.id=o.contact_id WHERE ${where} ORDER BY ${when} DESC,p.id DESC LIMIT $${args.length}`, args),
          db(`SELECT COUNT(*) FILTER(WHERE p.status='paid')::int n,COALESCE(SUM(p.amount) FILTER(WHERE p.status='paid'),0)::float gross,COALESCE(SUM(p.fee) FILTER(WHERE p.status='paid'),0)::float fees,COUNT(*) FILTER(WHERE p.status='pending')::int pending,COALESCE(SUM(p.amount) FILTER(WHERE p.status='pending'),0)::float pending_amount,COUNT(*) FILTER(WHERE p.status='duplicate')::int duplicates FROM link_order_payments p WHERE ${periodWhere}`, periodArgs),
          db(`SELECT to_char(paid_at::date,'YYYY-MM-DD') AS day,COALESCE(SUM(amount),0)::float AS amount FROM link_order_payments WHERE site_id=$1 AND status='paid' AND paid_at IS NOT NULL AND paid_at>NOW()-interval '16 days' GROUP BY paid_at::date`, [site.id]).catch(e => { console.error("LINK PAYMENTS CHART:", e && e.message); return { rows: [] }; })]);
      } catch (e) { console.error("LINK PAYMENTS ERROR:", e && e.message, "| sql args:", JSON.stringify(args)); throw e; }
      const byDay = new Map(sr.rows.map(r => [r.day, Number(r.amount)])), ser = { rows: [] };
      for (let i = 13; i >= 0; i--) { const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); ser.rows.push({ day, amount: byDay.get(day) || 0 }); }
      const t = tot.rows[0];
      return out(res, { payments: rows.rows.map(x => ({ id: Number(x.id), ref: x.tx_ref, orderId: Number(x.order_id), code: x.code, customer: x.name, phone: x.phone || "", email: x.email || "", amount: Number(x.amount), fee: Number(x.fee), net: round2(Number(x.amount) - Number(x.fee)), status: x.status, method: x.method || "", paidAt: x.paid_at, createdAt: x.created_at })),
        totals: { ...t, net: round2(t.gross - t.fees) }, series: ser.rows });
    }
    return false;
  }

  /* ---------- admin ---------- */
  async function adminStats() {
    await ensureTables();
    const [t, p, s] = await Promise.all([
      db(`SELECT COUNT(*) FILTER(WHERE status='paid')::int n,COALESCE(SUM(amount) FILTER(WHERE status='paid'),0)::float volume,COALESCE(SUM(fee) FILTER(WHERE status='paid'),0)::float fees,COUNT(*) FILTER(WHERE status='duplicate')::int duplicates,COUNT(*) FILTER(WHERE status='pending')::int pending FROM link_order_payments`),
      db(`SELECT p.tx_ref,p.amount,p.fee,p.status,p.reason,p.paid_at,p.created_at,s.username FROM link_order_payments p JOIN link_sites s ON s.id=p.site_id ORDER BY p.id DESC LIMIT 25`),
      db(`SELECT COUNT(*) FILTER(WHERE premium_until>NOW())::int active,COUNT(*) FILTER(WHERE premium_until IS NOT NULL)::int ever FROM link_sites`)]);
    return { ...t.rows[0], premiumSites: s.rows[0].active, premiumEver: s.rows[0].ever, recent: p.rows.map(x => ({ ...x, amount: Number(x.amount), fee: Number(x.fee) })) };
  }

  return { __buy: buyPremium, ensureTables, ownerRoute, canPay, startPay, verifyPay, settle, onFlutterwave, reconcile, adminStats, payoutOf };
}

module.exports = { createPremium, feeFor, isPremium, nameMatches, maskAccount, evaluateVerification, newTxRef, isLinkTxRef, TXREF_PREFIX, MIN_PAY };
