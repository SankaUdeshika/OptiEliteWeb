const getAppDb = require("../db/appDb");
const { calculate, normalizeMobile } = require("../public/assets/js/smsTools.js");

/* ───────────── helpers ───────────── */

class UserError extends Error {
  constructor(message, status = 400, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const run = (db, sql, params = []) =>
  new Promise((resolve, reject) =>
    db.query(sql, params, (err, result) => (err ? reject(err) : resolve(result)))
  );

const handle = (label, fn) => async (req, res) => {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ error: "Not logged in" });
  }
  const db = getAppDb(req.session.user.db_name);
  try {
    await fn(req, res, db);
  } catch (err) {
    if (err instanceof UserError) {
      res.status(err.status).json({ error: err.message, ...err.extra });
    } else {
      console.error(label, err);
      res.status(500).json({ error: "Server error" });
    }
  } finally {
    db.end();
  }
};

const text = (v) => (v === undefined || v === null ? "" : String(v).trim());
const fmtDate = (d) => {
  if (!(d instanceof Date)) return d ? String(d) : "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const API_BASE = () => (process.env.SMS_API_BASE || "https://app.text.lk/api/v3").replace(/\/$/, "");
const CHUNK_SIZE = 100;          // recipients per provider request
const MAX_RECIPIENTS = 2000;     // safety limit per send
const MAX_UNITS_PER_MESSAGE = 10;
const sending = new Set();       // user ids with a send in progress (stops double clicks)

/* ───────────── text.lk ───────────── */

// The API token + sender id belong to the signed-in user (users table) and NEVER go to the browser
async function getConfig(db, req) {
  const r = await run(db, "SELECT `sms_api_token`, `sms_sender_id` FROM `users` WHERE `id` = ?", [req.session.user.id]);
  const token = r.length ? text(r[0].sms_api_token) : "";
  if (!token) throw new UserError("SMS is not available for your account.", 403);
  const senderId = r.length ? text(r[0].sms_sender_id) : "";
  if (!senderId) throw new UserError("No SMS sender ID is set for your account.", 403);
  return { token, senderId };
}

async function callProvider(cfg, method, path, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(API_BASE() + path, {
      method,
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const data = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, data };
  } catch (e) {
    throw new UserError(
      e.name === "AbortError" ? "The SMS provider did not respond in time." : "Could not reach the SMS provider.",
      502
    );
  } finally {
    clearTimeout(timer);
  }
}

async function getBalance(cfg) {
  const r = await callProvider(cfg, "GET", "/balance");
  const d = r.data && r.data.data;
  if (!r.ok || !d || d.remaining_balance === undefined) {
    throw new UserError(
      "Could not read the SMS balance" + (r.data && r.data.message ? ` (${r.data.message})` : "."), 502
    );
  }
  return { remaining: parseInt(d.remaining_balance, 10) || 0, expiredOn: d.expired_on || "" };
}

// sends in chunks; stops at the first failed chunk so nothing is wasted
async function dispatch(cfg, numbers, message) {
  let sent = 0;
  const failedNumbers = [];
  let providerMessage = "";

  for (let i = 0; i < numbers.length; i += CHUNK_SIZE) {
    const chunk = numbers.slice(i, i + CHUNK_SIZE);
    if (providerMessage) { failedNumbers.push(...chunk); continue; }

    const r = await callProvider(cfg, "POST", "/sms/send", {
      recipient: chunk.join(","),
      sender_id: cfg.senderId,
      type: "plain",
      message,
    });
    // the provider answers { status: true|false, message } – HTTP 200 alone is not enough
    const ok = r.ok && r.data && (r.data.status === true || r.data.status === "success");
    if (ok) sent += chunk.length;
    else {
      failedNumbers.push(...chunk);
      providerMessage = (r.data && r.data.message) || `The SMS provider returned status ${r.status}.`;
    }
  }
  return { sent, failedNumbers, providerMessage };
}

const addLog = async (db, req, message) => {
  try {
    await run(
      db,
      "INSERT INTO `activity_log` (`log_text`, `users_id`, `date`, `activity_priority_id`) VALUES (?, ?, CURDATE(), 2)",
      [message, req.session.user.id]
    );
  } catch (e) {
    console.error("activity log failed", e.message);
  }
};
const who = (req) => `${req.session.user.fname || ""} ${req.session.user.lname || ""}`.trim();

/* ───────────── status / balance ───────────── */

// GET /api/sms/status
const getStatus = handle("getStatus", async (req, res, db) => {
  let cfg;
  try {
    cfg = await getConfig(db, req);
  } catch (e) {
    if (e instanceof UserError && e.status === 403) return res.json({ available: false, reason: e.message });
    throw e;
  }
  // ?light=1 → only "is SMS enabled for this user" (no call to the provider)
  if (req.query.light) return res.json({ available: true, senderId: cfg.senderId });
  try {
    const b = await getBalance(cfg);
    res.json({ available: true, senderId: cfg.senderId, remaining: b.remaining, expiredOn: b.expiredOn });
  } catch (e) {
    if (!(e instanceof UserError)) throw e;
    res.json({ available: true, senderId: cfg.senderId, remaining: null, expiredOn: "", error: e.message });
  }
});

/* ───────────── audience ───────────── */

const AUDIENCE = {
  everyone: () => ({}),
  women: () => ({ where: "c.`gender_gender_id` = 2" }),
  men: () => ({ where: "c.`gender_gender_id` = 1" }),
  over18: () => ({ where: "TIMESTAMPDIFF(YEAR, c.`birthday`, CURDATE()) >= 18" }),
  under18: () => ({ where: "TIMESTAMPDIFF(YEAR, c.`birthday`, CURDATE()) < 18" }),
  over50: () => ({ where: "TIMESTAMPDIFF(YEAR, c.`birthday`, CURDATE()) >= 50" }),
  under50: () => ({ where: "TIMESTAMPDIFF(YEAR, c.`birthday`, CURDATE()) < 50" }),
  // same day and month, any year (the Java app only matched people born today)
  birthdays: () => ({ where: "DATE_FORMAT(c.`birthday`, '%m-%d') = DATE_FORMAT(CURDATE(), '%m-%d')" }),
  pending: () => ({
    where: "EXISTS (SELECT 1 FROM `invoice` i WHERE i.`customer_mobile` = c.`mobile` AND i.`payment_status_id` = 1)",
    extra: ", (SELECT COALESCE(SUM(i.`total_price`), 0) FROM `invoice` i WHERE i.`customer_mobile` = c.`mobile` AND i.`payment_status_id` = 1) AS `due`",
  }),
  invoices: (q) => {
    const from = text(q.from), to = text(q.to);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new UserError("Please select a start date.");
    if (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) throw new UserError("Please select a valid end date.");
    if (!to) return { where: "EXISTS (SELECT 1 FROM `invoice` i WHERE i.`customer_mobile` = c.`mobile` AND i.`date` = ?)", params: [from] };
    const [a, b] = from <= to ? [from, to] : [to, from];
    return { where: "EXISTS (SELECT 1 FROM `invoice` i WHERE i.`customer_mobile` = c.`mobile` AND i.`date` BETWEEN ? AND ?)", params: [a, b] };
  },
};

// GET /api/sms/audience?type=&q=&from=&to=
const getAudience = handle("getAudience", async (req, res, db) => {
  const type = text(req.query.type) || "everyone";
  if (!AUDIENCE[type]) throw new UserError("Unknown audience.");
  const part = AUDIENCE[type](req.query);

  const where = [];
  const params = [];
  if (part.where) { where.push(part.where); params.push(...(part.params || [])); }
  if (text(req.query.q)) {
    where.push("(c.`mobile` LIKE ? OR c.`name` LIKE ?)");
    params.push(`%${text(req.query.q)}%`, `%${text(req.query.q)}%`);
  }

  const rows = await run(
    db,
    "SELECT c.`mobile`, c.`name`, c.`birthday`" + (part.extra || ", NULL AS `due`") + " FROM `customer` c " +
      (where.length ? "WHERE " + where.join(" AND ") + " " : "") + "ORDER BY c.`name` LIMIT 5000",
    params
  );

  // keep only valid mobile numbers, one row per number
  const seen = new Set();
  let invalid = 0;
  const list = [];
  for (const r of rows) {
    const smsNumber = normalizeMobile(r.mobile);
    if (!smsNumber) { invalid++; continue; }
    if (seen.has(smsNumber)) continue;
    seen.add(smsNumber);
    list.push({ mobile: r.mobile, smsNumber, name: r.name, birthday: fmtDate(r.birthday), due: r.due === null ? null : Number(r.due) || 0 });
  }
  res.json({ rows: list, skippedInvalid: invalid });
});

/* ───────────── templates ───────────── */

// GET /api/sms/templates
const listTemplates = handle("listTemplates", async (req, res, db) => {
  res.json(await run(db, "SELECT `id`, `message_name`, `message` FROM `sms_templates` ORDER BY `id`"));
});

// PUT /api/sms/templates/:id   { message }
const updateTemplate = handle("updateTemplate", async (req, res, db) => {
  const message = String(req.body.message === undefined || req.body.message === null ? "" : req.body.message);
  if (!message.trim()) throw new UserError("The message cannot be empty.");
  if (calculate(message).units > MAX_UNITS_PER_MESSAGE) throw new UserError(`The message is too long (more than ${MAX_UNITS_PER_MESSAGE} SMS units).`);
  const old = await run(db, "SELECT `id` FROM `sms_templates` WHERE `id` = ?", [req.params.id]);
  if (!old.length) throw new UserError("Template not found.", 404);
  try {
    await run(db, "UPDATE `sms_templates` SET `message` = ? WHERE `id` = ?", [message, req.params.id]);
  } catch (e) {
    // 4-byte characters (emoji) are rejected when the connection/table is not utf8mb4
    if (e.code === "ER_TRUNCATED_WRONG_VALUE_FOR_FIELD" || e.code === "ER_TRUNCATED_WRONG_VALUE") {
      throw new UserError("The database cannot store some characters in this message (for example emoji). Please remove them and try again.");
    }
    throw e;
  }
  res.json({ success: true });
});

/* ───────────── sending ───────────── */

// POST /api/sms/send   { numbers: [...], message }
const sendBroadcast = handle("sendBroadcast", async (req, res, db) => {
  const userId = req.session.user.id;
  if (sending.has(userId)) throw new UserError("A send is already in progress. Please wait for it to finish.", 409);
  sending.add(userId);
  try {
    const cfg = await getConfig(db, req);

    const message = String(req.body.message === undefined || req.body.message === null ? "" : req.body.message);
    if (!message.trim()) throw new UserError("Please enter the message.");
    const info = calculate(message);
    if (info.units > MAX_UNITS_PER_MESSAGE) throw new UserError(`The message is too long (${info.units} SMS units, the limit is ${MAX_UNITS_PER_MESSAGE}).`);

    const rawList = Array.isArray(req.body.numbers) ? req.body.numbers : String(req.body.numbers || "").split(",");
    const numbers = [...new Set(rawList.map(normalizeMobile).filter(Boolean))];
    const invalid = rawList.length - rawList.filter((n) => normalizeMobile(n)).length;
    if (!numbers.length) throw new UserError("Please add at least one valid recipient.");
    if (numbers.length > MAX_RECIPIENTS) throw new UserError(`You can send to at most ${MAX_RECIPIENTS} recipients at a time.`);

    // every recipient uses one unit PER PART of the message
    const required = numbers.length * info.units;
    const balance = await getBalance(cfg);
    if (required > balance.remaining) {
      throw new UserError(
        `Not enough SMS units: this needs ${required} (${numbers.length} recipients × ${info.units} unit${info.units > 1 ? "s" : ""}) but only ${balance.remaining} are left.`,
        400, { required, remaining: balance.remaining }
      );
    }

    const result = await dispatch(cfg, numbers, message);

    if (result.sent > 0) await addLog(db, req, `${who(req)} sent SMS messages (${result.sent} recipient${result.sent > 1 ? "s" : ""})`);

    let remaining = null;
    try { remaining = (await getBalance(cfg)).remaining; } catch (e) { /* balance refresh is best effort */ }

    const body = {
      success: result.failedNumbers.length === 0,
      sent: result.sent,
      failed: result.failedNumbers.length,
      failedNumbers: result.failedNumbers,
      invalidSkipped: invalid,
      units: info.units,
      unitsUsed: result.sent * info.units,
      remaining,
      error: result.providerMessage || undefined,
    };
    res.status(result.sent === 0 ? 502 : result.failedNumbers.length ? 207 : 200).json(body);
  } finally {
    sending.delete(userId);
  }
});

// POST /api/sms/invoice-thankyou/:invoiceId   (port of SMS.invoiceThankYou_sms)
const invoiceThankYou = handle("invoiceThankYou", async (req, res, db) => {
  const cfg = await getConfig(db, req);
  const inv = await run(db, "SELECT `customer_mobile` FROM `invoice` WHERE `invoice_id` = ?", [req.params.invoiceId]);
  if (!inv.length) throw new UserError(`Invoice not found: ${req.params.invoiceId}`, 404);
  const tpl = await run(db, "SELECT `message` FROM `sms_templates` WHERE `message_name` = 'invoice_thankyou'");
  if (!tpl.length) throw new UserError("SMS template 'invoice_thankyou' not found.", 404);

  const number = normalizeMobile(inv[0].customer_mobile);
  if (!number) throw new UserError("This customer has no valid mobile number.");

  const message = String(tpl[0].message || "");
  if (!message.trim()) throw new UserError("The 'invoice_thankyou' template is empty.");
  const info = calculate(message);
  const balance = await getBalance(cfg);
  if (info.units > balance.remaining) throw new UserError("Not enough SMS balance to send the message.", 400);

  const result = await dispatch(cfg, [number], message);
  if (!result.sent) throw new UserError(result.providerMessage || "The SMS could not be sent.", 502);
  await addLog(db, req, `${who(req)} sent a thank-you SMS for invoice ${req.params.invoiceId}`);
  res.json({ success: true, units: info.units });
});

module.exports = { getStatus, getAudience, listTemplates, updateTemplate, sendBroadcast, invoiceThankYou };