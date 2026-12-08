const mysql = require("mysql2");
const getAppDb = require("../db/appDb");

/* ───────────── settings ───────────── */

// true  = only users whose user_type is "admin" can delete (same rule the old "Delete Bill" button used)
// false = every signed-in user can delete
const ADMIN_ONLY = true;

// Tables that belong to the order itself → table : column that holds the invoice id.
// They are deleted together with the order. Any OTHER table that still points at the
// order (for example `repair`) blocks the delete instead of being wiped silently.
const OWNED_TABLES = {
  advance_payment_history: "invoice_invoice_id",
  extra_charges: "invoice_invoice_id",
  invoice_item: "invoice_id",
  invoiced_lens: "invoice_invoice_id",
};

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
    db.query(sql, params, (err, result) =>
      err ? reject(err) : resolve(result),
    ),
  );
const begin = (db) =>
  new Promise((res, rej) => db.beginTransaction((e) => (e ? rej(e) : res())));
const commit = (db) =>
  new Promise((res, rej) => db.commit((e) => (e ? rej(e) : res())));
const rollback = (db) => new Promise((res) => db.rollback(() => res()));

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

async function isAdmin(db, userId) {
  const r = await run(
    db,
    "SELECT `user_type`.`Type` AS `type` FROM `users` " +
      "INNER JOIN `user_type` ON `users`.`user_type_id` = `user_type`.`id` WHERE `users`.`id` = ?",
    [userId],
  );
  return r.length > 0 && String(r[0].type).trim().toLowerCase() === "admin";
}

// every table with a foreign key to invoice.invoice_id that is NOT in OWNED_TABLES
// and still holds rows for this order, e.g. "repair (1)"
async function findOtherReferences(db, invoiceId) {
  const refs = await run(
    db,
    "SELECT DISTINCT `TABLE_NAME` AS `t`, `COLUMN_NAME` AS `c` FROM information_schema.KEY_COLUMN_USAGE " +
      "WHERE `TABLE_SCHEMA` = DATABASE() AND `REFERENCED_TABLE_SCHEMA` = DATABASE() " +
      "AND `REFERENCED_TABLE_NAME` = 'invoice' AND `REFERENCED_COLUMN_NAME` = 'invoice_id'",
  );
  const found = [];
  for (const { t, c } of refs) {
    if (
      Object.prototype.hasOwnProperty.call(
        OWNED_TABLES,
        String(t).toLowerCase(),
      )
    )
      continue;
    // identifiers come from the database catalog, and are escaped anyway
    const r = await run(
      db,
      `SELECT COUNT(*) AS n FROM ${mysql.escapeId(t)} WHERE ${mysql.escapeId(c)} = ?`,
      [invoiceId],
    );
    if (r[0].n > 0) found.push(`${t} (${r[0].n})`);
  }
  return found;
}

/* ───────────── handlers ───────────── */

// GET /api/orders/can-delete  → lets the page decide whether to show the Delete button
const canDelete = handle("canDelete", async (req, res, db) => {
  res.json({
    allowed: !ADMIN_ONLY || (await isAdmin(db, req.session.user.id)),
  });
});

// DELETE /api/orders/:id
// One transaction: put the frames back into stock, delete payments / extra charges / items / the invoice.
// Either everything happens or nothing does.
const deleteOrder = handle("deleteOrder", async (req, res, db) => {
  if (ADMIN_ONLY && !(await isAdmin(db, req.session.user.id))) {
    throw new UserError("Only an administrator can delete an order.", 403);
  }

  const invoiceId = String(req.params.id);
  let restocked = 0;

  await begin(db);
  try {
    // 1. the order must exist (and stays locked until we finish)
    const inv = await run(
      db,
      "SELECT `invoice_id` FROM `invoice` WHERE `invoice_id` = ? FOR UPDATE",
      [invoiceId],
    );
    if (!inv.length)
      throw new UserError(
        `Order ${invoiceId} was not found. It may already be deleted.`,
        404,
      );

    // 2. is anything else still pointing at this order? (for example a repair note)
    const blockers = await findOtherReferences(db, invoiceId);
    if (blockers.length) {
      throw new UserError(
        `Order ${invoiceId} cannot be deleted because it is still used by: ${blockers.join(", ")}. Please delete those records first.`,
        409,
        { blockers },
      );
    }

    // 3. put the frames back into stock
    const items = await run(
      db,
      "SELECT `stock_id`, `qty` FROM `invoice_item` WHERE `invoice_id` = ?",
      [invoiceId],
    );
    for (const it of items) {
      if (it.stock_id === null || it.stock_id === undefined) continue;
      const qty = Math.round(Number(String(it.qty).trim()));
      if (!Number.isFinite(qty))
        throw new UserError(
          `Invalid quantity '${it.qty}' on stock item ${it.stock_id}.`,
          422,
        );
      await run(db, "UPDATE `stock` SET `qty` = `qty` + ? WHERE `id` = ?", [
        qty,
        it.stock_id,
      ]);
      restocked += qty;
    }

    // 4. delete the order's own records, then the order
    for (const [table, column] of Object.entries(OWNED_TABLES)) {
      await run(
        db,
        `DELETE FROM ${mysql.escapeId(table)} WHERE ${mysql.escapeId(column)} = ?`,
        [invoiceId],
      );
    }
    const del = await run(db, "DELETE FROM `invoice` WHERE `invoice_id` = ?", [
      invoiceId,
    ]);
    if (del.affectedRows !== 1)
      throw new UserError(
        `Order ${invoiceId} could not be deleted. Nothing was changed.`,
        500,
      );

    await commit(db);
  } catch (err) {
    await rollback(db);
    if (err instanceof UserError) throw err;
    console.error("deleteOrder rolled back:", err);
    throw new UserError(
      `The order was NOT deleted and nothing was changed (database error${err.code ? " " + err.code : ""}). Please check the server log.`,
      500,
    );
  }

  // activity log (priority 1, same text as the Java app) – only after a real delete, never blocks the response
  try {
    const u = req.session.user;
    await run(
      db,
      "INSERT INTO `activity_log` (`log_text`, `users_id`, `date`, `activity_priority_id`) VALUES (?, ?, CURDATE(), 1)",
      [
        `No:- ${invoiceId} Order was deleted by ${u.fname || ""} ${u.lname || ""}`.trim(),
        u.id,
      ],
    );
  } catch (e) {
    console.error("activity log failed", e.message);
  }

  res.json({
    success: true,
    restocked,
    message: `Order ${invoiceId} was deleted and its items were put back into stock.`,
  });
});

module.exports = { canDelete, deleteOrder };
