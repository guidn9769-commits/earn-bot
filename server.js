const crypto = require("crypto");
const path = require("path");
const express = require("express");
const admin = require("firebase-admin");

const { BOT_TOKEN, ADMIN_ID, CHANNEL_USERNAME, ADSGRAM_SECRET, DATABASE_URL } = process.env;
if (!BOT_TOKEN || !ADMIN_ID || !process.env.FIREBASE_SERVICE_ACCOUNT || !DATABASE_URL) {
  console.error("BOT_TOKEN, ADMIN_ID, FIREBASE_SERVICE_ACCOUNT, DATABASE_URL সেট করুন (.env.example দেখুন)");
  process.exit(1);
}
admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
  databaseURL: DATABASE_URL,
});
const db = admin.database();
const TS = admin.database.ServerValue.TIMESTAMP;
const DEFAULTS = {
  adsgramBlockId: "", directLinkUrl: "https://google.com", channelLink: "https://t.me/telegram",
  videoAdRate: 0.08, visitRate: 0.06, channelBonus: 0.15, minWithdraw: 10,
};
const AD_COOLDOWN = 10000, VISIT_COOLDOWN = 15000, VISIT_MIN = 15000, VISIT_MAX = 600000;
const r2 = (n) => Math.round(n * 100) / 100;

const app = express();
app.use(express.json({ limit: "10kb" }));
const page = require("./page.js");
app.get("/", (req, res) => res.type("html").send(page));

/* ---------- Telegram initData যাচাই ---------- */
function verifyInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calc = crypto.createHmac("sha256", secret).update(check).digest("hex");
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(params.get("auth_date")) > 86400) return null;
  try { return JSON.parse(params.get("user")); } catch { return null; }
}
function auth(req, res, next) {
  const u = verifyInitData(req.get("X-Init-Data"));
  if (!u) return res.status(401).json({ error: "অনুমোদন ব্যর্থ, টেলিগ্রাম থেকে খুলুন" });
  req.tg = { id: String(u.id), name: u.first_name || "ইউজার" };
  req.isAdmin = req.tg.id === String(ADMIN_ID);
  next();
}
const adminOnly = (req, res, next) => (req.isAdmin ? next() : res.status(403).json({ error: "অনুমতি নেই" }));
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  if (!e.status) console.error(e);
  res.status(e.status || 500).json({ error: e.status ? e.message : "সার্ভার ত্রুটি" });
});
const fail = (status, message) => Object.assign(new Error(message), { status });

async function getSettings() {
  return { ...DEFAULTS, ...((await db.ref("settings").get()).val() || {}) };
}
async function tgApi(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json();
}
// ব্যালেন্স যোগ + কুলডাউন একসাথে, একটাই অ্যাটমিক ট্রানজেকশনে
async function credit(uid, amount, field, cooldown) {
  const ref = db.ref(`users/${uid}`);
  const { committed, snapshot } = await ref.transaction((u) => {
    if (!u) return u;
    if (field && Date.now() - (u[field] || 0) < cooldown) return;
    u.balance = r2((Number(u.balance) || 0) + amount);
    if (field) u[field] = Date.now();
    return u;
  });
  if (!committed) throw fail(429, "একটু অপেক্ষা করুন");
  return snapshot.val();
}

/* ---------- ইউজার ---------- */
app.post("/api/me", auth, wrap(async (req, res) => {
  const ref = db.ref(`users/${req.tg.id}`);
  await ref.transaction((u) => u || {
    id: req.tg.id, firstName: req.tg.name, balance: 0, channelJoined: false,
    lastAdTime: 0, lastVisitTime: 0, createdAt: Date.now(),
  });
  const [user, settings, w] = await Promise.all([
    ref.get(), getSettings(),
    db.ref("withdrawals").orderByChild("userId").equalTo(req.tg.id).limitToLast(30).get(),
  ]);
  const withdrawals = [];
  w.forEach((c) => { withdrawals.unshift({ id: c.key, ...c.val() }); });
  res.json({ user: user.val(), settings, withdrawals, isAdmin: req.isAdmin, serverTime: Date.now() });
}));

/* ---------- ১. ভিডিও অ্যাড: AdsGram সার্ভার-টু-সার্ভার রিওয়ার্ড ----------
   AdsGram ব্লকের Reward URL: https://YOUR_DOMAIN/api/adsgram?userid=[userId]&secret=ADSGRAM_SECRET */
app.get("/api/adsgram", wrap(async (req, res) => {
  const a = Buffer.from(String(req.query.secret || "")), b = Buffer.from(ADSGRAM_SECRET || "x");
  if (!ADSGRAM_SECRET || a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail(403, "forbidden");
  const uid = String(req.query.userid || "");
  if (!/^\d+$/.test(uid) || !(await db.ref(`users/${uid}`).get()).exists()) throw fail(404, "no user");
  await credit(uid, (await getSettings()).videoAdRate, "lastAdTime", AD_COOLDOWN);
  res.json({ ok: true });
}));

/* ---------- ২. ওয়েবসাইট ভিজিট (সার্ভারের ঘড়িতে সময় মাপা) ---------- */
app.post("/api/visit/start", auth, wrap(async (req, res) => {
  await db.ref(`visits/${req.tg.id}`).set(Date.now());
  res.json({ ok: true });
}));
app.post("/api/visit/claim", auth, wrap(async (req, res) => {
  const ref = db.ref(`visits/${req.tg.id}`);
  const started = (await ref.get()).val() || 0;
  const el = Date.now() - started;
  if (el < VISIT_MIN || el > VISIT_MAX) throw fail(400, "ভিজিট সময় পূরণ হয়নি");
  await ref.remove();
  const s = await getSettings();
  const u = await credit(req.tg.id, s.visitRate, "lastVisitTime", VISIT_COOLDOWN);
  res.json({ balance: u.balance });
}));

/* ---------- ৩. চ্যানেল বোনাস (সত্যিই জয়েন করেছে কিনা টেলিগ্রাম থেকে যাচাই) ---------- */
app.post("/api/channel/claim", auth, wrap(async (req, res) => {
  if (!CHANNEL_USERNAME) throw fail(500, "CHANNEL_USERNAME সেট করা নেই");
  const m = await tgApi("getChatMember", { chat_id: CHANNEL_USERNAME, user_id: Number(req.tg.id) });
  if (!m.ok || !["member", "administrator", "creator"].includes(m.result.status))
    throw fail(400, "আগে চ্যানেলে জয়েন করুন");
  const bonus = (await getSettings()).channelBonus;
  const { committed } = await db.ref(`users/${req.tg.id}`).transaction((u) => {
    if (!u || u.channelJoined) return;
    u.channelJoined = true;
    u.balance = r2((Number(u.balance) || 0) + bonus);
    return u;
  });
  if (!committed) throw fail(400, "বোনাস আগেই নেওয়া হয়েছে");
  res.json({ ok: true });
}));

/* ---------- ৪. উইথড্র ---------- */
app.post("/api/withdraw", auth, wrap(async (req, res) => {
  const { method, number } = req.body;
  const amount = r2(Number(req.body.amount));
  const s = await getSettings();
  if (!["bKash", "Nagad"].includes(method) && !["বিকাশ", "নগদ"].includes(method)) throw fail(400, "মেথড ভুল");
  if (!/^01\d{9}$/.test(String(number))) throw fail(400, "সঠিক ১১ ডিজিটের নম্বর দিন");
  if (!(amount >= s.minWithdraw)) throw fail(400, `নূন্যতম উইথড্র ৳ ${s.minWithdraw}`);
  // আগে ব্যালেন্স কাটা, তারপর নম্বর লক (ব্যালেন্সহীন কেউ অন্যের নম্বর লক করতে পারবে না)
  const d = await db.ref(`users/${req.tg.id}/balance`).transaction((b) => ((Number(b) || 0) >= amount ? r2(b - amount) : undefined));
  if (!d.committed) throw fail(400, "ব্যালেন্স অপর্যাপ্ত");
  const lock = await db.ref(`usedNumbers/${number}`).transaction((v) => (v && v.userId !== req.tg.id ? undefined : { userId: req.tg.id, at: Date.now() }));
  if (!lock.committed) {
    await db.ref(`users/${req.tg.id}/balance`).transaction((b) => r2((Number(b) || 0) + amount));
    throw fail(400, "এই নম্বর অন্য অ্যাকাউন্টে ব্যবহৃত");
  }
  await db.ref("withdrawals").push({
    userId: req.tg.id, userName: req.tg.name, method, number: String(number), amount, status: "Pending", timestamp: TS,
  });
  await tgApi("sendMessage", {
    chat_id: ADMIN_ID, parse_mode: "HTML",
    text: `🔔 <b>নতুন উইথড্র</b>\n👤 ${esc(req.tg.name)} (<code>${req.tg.id}</code>)\n💳 ${esc(method)}: <code>${number}</code>\n💰 ৳ ${amount.toFixed(2)}`,
  }).catch(() => {});
  res.json({ ok: true });
}));
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

/* ---------- অ্যাডমিন (শুধু ADMIN_ID-র টেলিগ্রাম অ্যাকাউন্ট) ---------- */
app.post("/api/admin/settings", auth, adminOnly, wrap(async (req, res) => {
  const b = req.body, num = (v, d) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  await db.ref("settings").update({
    adsgramBlockId: String(b.adsgramBlockId || "").slice(0, 60),
    directLinkUrl: String(b.directLinkUrl || "").slice(0, 500),
    channelLink: String(b.channelLink || "").slice(0, 200),
    videoAdRate: num(b.videoAdRate, 0.08), visitRate: num(b.visitRate, 0.06),
    channelBonus: num(b.channelBonus, 0.15), minWithdraw: num(b.minWithdraw, 10),
  });
  res.json({ ok: true });
}));
app.post("/api/admin/withdrawals", auth, adminOnly, wrap(async (req, res) => {
  const snap = await db.ref("withdrawals").orderByChild("status").equalTo("Pending").get();
  const list = [];
  snap.forEach((c) => { list.push({ id: c.key, ...c.val() }); });
  res.json({ list });
}));
app.post("/api/admin/decide", auth, adminOnly, wrap(async (req, res) => {
  const { id, action } = req.body;
  if (!["Paid", "Rejected"].includes(action) || !/^[-\w]+$/.test(String(id))) throw fail(400, "ভুল অনুরোধ");
  const ref = db.ref(`withdrawals/${id}`);
  const { committed, snapshot } = await ref.transaction((w) => (w && w.status === "Pending" ? { ...w, status: action } : undefined));
  if (!committed) throw fail(400, "রিকোয়েস্ট পেন্ডিং নয়");
  const w = snapshot.val();
  if (action === "Rejected")
    await db.ref(`users/${w.userId}/balance`).transaction((b) => r2((Number(b) || 0) + Number(w.amount)));
  res.json({ ok: true });
}));

if (require.main === module) app.listen(process.env.PORT || 3000, () => console.log("চলছে ✔"));
module.exports = app;
