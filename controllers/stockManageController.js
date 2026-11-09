const getAppDb = require("../db/appDb");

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

// one wrapper for every handler: login check, db open/close, error handling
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

const fmtDate = (d) => {
  if (!(d instanceof Date)) return d ? String(d) : "";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

const text = (v) => (v === undefined || v === null ? "" : String(v).trim());

const money = (v, label, { required = false, min = 0, positive = false } = {}) => {
  if (v === undefined || v === null || String(v).trim() === "") {
    if (required) throw new UserError(`Please enter ${label}.`);
    return null;
  }
  const n = Number(String(v).replace(/,/g, ""));
  if (!Number.isFinite(n)) throw new UserError(`${label} must be a valid number.`);
  if (positive && n <= 0) throw new UserError(`${label} must be greater than 0.`);
  if (n < min) throw new UserError(`${label} cannot be negative.`);
  return Math.round(n * 100) / 100;
};

const wholeNumber = (v, label) => {
  if (!/^\d+$/.test(String(v === undefined || v === null ? "" : v).trim())) {
    throw new UserError(`${label} must be a whole number (0 or more).`);
  }
  return parseInt(v, 10);
};

const dateOrToday = (v) => {
  const s = text(v);
  if (!s) return fmtDate(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new UserError("Please select a valid date.");
  return s;
};

// some columns are not present in every client database – check once and remember
const colCache = new Map();
async function hasColumn(db, dbName, table, column) {
  const key = `${dbName}.${table}.${column}`;
  if (!colCache.has(key)) {
    const r = await run(db, `SHOW COLUMNS FROM \`${table}\` LIKE ?`, [column]);
    colCache.set(key, r.length > 0);
  }
  return colCache.get(key);
}

const userLocationId = async (db, req) => {
  // the session copy goes stale after "updateLocation", so read it from the DB
  const r = await run(db, "SELECT `location_id` FROM `users` WHERE `id` = ?", [req.session.user.id]);
  return r.length ? r[0].location_id : req.session.user.location_id;
};

const separateBranches = async (db) => {
  const r = await run(db, "SELECT `is_saperate_branches` FROM `settings` WHERE `setting_id` = 1");
  return r.length ? !!r[0].is_saperate_branches : false;
};

// activity log (priority 3 like the Java stock screens) – never blocks the request
const addLog = async (db, req, message) => {
  try {
    const u = req.session.user;
    await run(
      db,
      "INSERT INTO `activity_log` (`log_text`, `users_id`, `date`, `activity_priority_id`) VALUES (?, ?, CURDATE(), 3)",
      [`${message} by ${u.fname || ""} ${u.lname || ""}`.trim(), u.id]
    );
  } catch (e) {
    console.error("activity log failed", e.message);
  }
};

const mustExist = async (db, sql, params, message) => {
  const r = await run(db, sql, params);
  if (!r.length) throw new UserError(message);
  return r[0];
};

const QUALITIES = [
  { id: 1, name: "Branded" },
  { id: 2, name: "Grade A" },
  { id: 3, name: "Grade B" },
];
const NAMELESS_CATEGORIES = [1, 4]; // frames & sunglasses have no product name (same as the Java screen)

/* ───────────── lookups (dropdowns) ───────────── */

const getLookups = handle("getLookups", async (req, res, db) => {
  const [locations, suppliers, brands, categories, subCategories, branches, locationId] = await Promise.all([
    run(db, "SELECT `id`, `location_name` FROM `location` ORDER BY `id`"),
    run(
      db,
      "SELECT s.`supplier_id`, s.`Supplier_Name`, c.`CompanyName` FROM `supplier` s " +
        "LEFT JOIN `company` c ON c.`id` = s.`company_id` ORDER BY s.`Supplier_Name`"
    ),
    run(db, "SELECT `id`, `brand_name` FROM `brand` ORDER BY `brand_name`"),
    run(db, "SELECT `id`, `Category` AS `name` FROM `category` ORDER BY `id`"),
    run(db, "SELECT `id`, `sub_category`, `category_id` FROM `sub_category` ORDER BY `sub_category`"),
    separateBranches(db),
    userLocationId(db, req),
  ]);
  res.json({
    locations, suppliers, brands, categories, subCategories,
    qualities: QUALITIES, namelessCategories: NAMELESS_CATEGORIES,
    separateBranches: branches, userLocationId: locationId,
  });
});

/* ───────────── PRODUCT STOCK ───────────── */

const stockSelect = (withColor) =>
  "SELECT s.`id` AS `stock_id`, s.`product_id` AS `product_code`, s.`product_intid`, p.`product_name`, " +
  "b.`brand_name`, sc.`sub_category`, s.`qty`, s.`SKU`, s.`cost`, s.`saling_price`, s.`stock_date`, " +
  "s.`FrameSize` AS `frame_size`, " + (withColor ? "s.`color`" : "NULL") + " AS `color`, " +
  "sup.`Supplier_Name`, s.`supplier_supplier_id` AS `supplier_id`, l.`location_name`, s.`location_id` " +
  "FROM `stock` s " +
  "INNER JOIN `product` p ON p.`intid` = s.`product_intid` " +
  "INNER JOIN `supplier` sup ON sup.`supplier_id` = s.`supplier_supplier_id` " +
  "INNER JOIN `location` l ON l.`id` = s.`location_id` " +
  "INNER JOIN `brand` b ON b.`id` = p.`brand_id` " +
  "INNER JOIN `sub_category` sc ON sc.`id` = p.`sub_category_id` ";

const shapeStock = (r) => ({ ...r, stock_date: fmtDate(r.stock_date) });

// GET /api/stock-manage/stock?q=&locationId=&brandId=&status=in|out&dateFrom=
const listStock = handle("listStock", async (req, res, db) => {
  const withColor = await hasColumn(db, req.session.user.db_name, "stock", "color");
  const { q, locationId, brandId, status, dateFrom } = req.query;
  const where = [];
  const params = [];

  if (text(q)) {
    const like = `%${text(q)}%`;
    where.push(
      "(s.`product_id` LIKE ? OR b.`brand_name` LIKE ? OR s.`SKU` LIKE ? OR sc.`sub_category` LIKE ? " +
        "OR sup.`Supplier_Name` LIKE ? OR p.`product_name` LIKE ?" + (/^\d+$/.test(text(q)) ? " OR s.`id` = ?)" : ")")
    );
    params.push(like, like, like, like, like, like);
    if (/^\d+$/.test(text(q))) params.push(text(q));
  }

  let restricted = false;
  if (text(locationId)) {
    where.push("s.`location_id` = ?");
    params.push(text(locationId));
  } else if (await separateBranches(db)) {
    // branches are separate: only show the signed-in user's branch
    where.push("s.`location_id` = ?");
    params.push(await userLocationId(db, req));
    restricted = true;
  }

  if (text(brandId)) { where.push("p.`brand_id` = ?"); params.push(text(brandId)); }
  if (status === "in") where.push("s.`qty` > 0");
  if (status === "out") where.push("s.`qty` <= 0");
  if (/^\d{4}-\d{2}-\d{2}$/.test(text(dateFrom))) { where.push("s.`stock_date` >= ?"); params.push(text(dateFrom)); }

  const rows = await run(
    db,
    stockSelect(withColor) + (where.length ? "WHERE " + where.join(" AND ") + " " : "") +
      "ORDER BY s.`id` DESC LIMIT 1000",
    params
  );
  res.json({ rows: rows.map(shapeStock), restrictedToBranch: restricted });
});

// POST /api/stock-manage/stock
const addStock = handle("addStock", async (req, res, db) => {
  const b = req.body;
  const product = await mustExist(
    db, "SELECT `intid`, `id` FROM `product` WHERE `intid` = ?", [text(b.productIntId)],
    "Please select a product."
  );
  const supplier = await mustExist(
    db, "SELECT `supplier_id` FROM `supplier` WHERE `supplier_id` = ?", [text(b.supplierId)],
    "Please select a supplier."
  );
  const location = await mustExist(
    db, "SELECT `id` FROM `location` WHERE `id` = ?", [text(b.locationId)],
    "Please select a branch."
  );
  const qty = wholeNumber(b.qty, "Quantity");
  const sellingPrice = money(b.sellingPrice, "Selling price", { required: true, positive: true });
  const cost = money(b.cost, "Cost") || 0;
  const stockDate = dateOrToday(b.stockDate);

  const withColor = await hasColumn(db, req.session.user.db_name, "stock", "color");
  const cols = ["product_id", "supplier_supplier_id", "location_id", "cost", "saling_price", "stock_date", "qty", "product_intid", "SKU", "FrameSize"];
  const vals = [product.id, supplier.supplier_id, location.id, cost, sellingPrice, stockDate, qty, product.intid, text(b.sku), text(b.frameSize)];
  if (withColor) { cols.push("color"); vals.push(text(b.color)); }

  const r = await run(
    db,
    `INSERT INTO \`stock\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    vals
  );
  await addLog(db, req, `New stock entered (${product.id} x ${qty})`);
  res.json({ success: true, id: r.insertId });
});

// PUT /api/stock-manage/stock/:id
const updateStock = handle("updateStock", async (req, res, db) => {
  const old = await mustExist(db, "SELECT * FROM `stock` WHERE `id` = ?", [req.params.id], "Stock record not found.");
  const b = req.body;
  const withColor = await hasColumn(db, req.session.user.db_name, "stock", "color");

  const qty = wholeNumber(b.qty, "Quantity");
  const sellingPrice = money(b.sellingPrice, "Selling price", { required: true, positive: true });
  const cost = b.cost === undefined ? Number(old.cost) || 0 : money(b.cost, "Cost") || 0;
  const stockDate = dateOrToday(b.stockDate);

  const locationId = b.locationId === undefined ? old.location_id
    : (await mustExist(db, "SELECT `id` FROM `location` WHERE `id` = ?", [text(b.locationId)], "Please select a branch.")).id;
  const supplierId = b.supplierId === undefined ? old.supplier_supplier_id
    : (await mustExist(db, "SELECT `supplier_id` FROM `supplier` WHERE `supplier_id` = ?", [text(b.supplierId)], "Please select a supplier.")).supplier_id;

  const set = ["qty = ?", "cost = ?", "saling_price = ?", "stock_date = ?", "location_id = ?", "supplier_supplier_id = ?", "SKU = ?", "FrameSize = ?"];
  const vals = [qty, cost, sellingPrice, stockDate, locationId, supplierId,
    b.sku === undefined ? old.SKU : text(b.sku), b.frameSize === undefined ? old.FrameSize : text(b.frameSize)];
  if (withColor) { set.push("color = ?"); vals.push(b.color === undefined ? old.color : text(b.color)); }
  vals.push(req.params.id);

  await run(db, `UPDATE \`stock\` SET ${set.join(", ")} WHERE \`id\` = ?`, vals);
  await addLog(db, req, `Stock #${req.params.id} (${old.product_id}) updated`);
  res.json({ success: true });
});

// DELETE /api/stock-manage/stock/:id  (refused when an invoice already used it)
const deleteStock = handle("deleteStock", async (req, res, db) => {
  const old = await mustExist(db, "SELECT `id`, `product_id` FROM `stock` WHERE `id` = ?", [req.params.id], "Stock record not found.");
  const used = await run(db, "SELECT COUNT(*) AS c FROM `invoice_item` WHERE `stock_id` = ?", [req.params.id]);
  if (used[0].c > 0) {
    throw new UserError(
      `This stock is used on ${used[0].c} invoice item(s) and cannot be deleted. Set its quantity to 0 instead.`,
      409
    );
  }
  await run(db, "DELETE FROM `stock` WHERE `id` = ?", [req.params.id]);
  await addLog(db, req, `Stock #${old.id} (${old.product_id}) deleted`);
  res.json({ success: true });
});

/* ───────────── PRODUCTS ───────────── */

const PRODUCT_SELECT =
  "SELECT p.`intid`, p.`id` AS `product_code`, p.`product_name`, p.`description`, p.`Quality_id`, p.`whole_sale`, " +
  "p.`brand_id`, b.`brand_name`, p.`sub_category_id`, sc.`sub_category`, sc.`category_id`, c.`Category` AS `category_name`, " +
  "(SELECT COALESCE(SUM(s.`qty`), 0) FROM `stock` s WHERE s.`product_intid` = p.`intid`) AS `total_qty` " +
  "FROM `product` p " +
  "INNER JOIN `brand` b ON b.`id` = p.`brand_id` " +
  "INNER JOIN `sub_category` sc ON sc.`id` = p.`sub_category_id` " +
  "INNER JOIN `category` c ON c.`id` = sc.`category_id` ";

// GET /api/stock-manage/products?q=&categoryId=&brandId=&limit=
const listProducts = handle("listProducts", async (req, res, db) => {
  const { q, categoryId, brandId } = req.query;
  const where = [];
  const params = [];
  if (text(q)) {
    const like = `%${text(q)}%`;
    where.push("(p.`id` LIKE ? OR b.`brand_name` LIKE ? OR p.`product_name` LIKE ? OR sc.`sub_category` LIKE ?)");
    params.push(like, like, like, like);
  }
  if (text(categoryId)) { where.push("sc.`category_id` = ?"); params.push(text(categoryId)); }
  if (text(brandId)) { where.push("p.`brand_id` = ?"); params.push(text(brandId)); }

  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 1000);
  const rows = await run(
    db,
    PRODUCT_SELECT + (where.length ? "WHERE " + where.join(" AND ") + " " : "") + "ORDER BY p.`intid` DESC LIMIT " + limit,
    params
  );
  res.json(rows);
});

// POST /api/stock-manage/products
const addProduct = handle("addProduct", async (req, res, db) => {
  const b = req.body;
  const code = text(b.code);
  if (!code) throw new UserError("Please enter a product code.");

  const categoryId = parseInt(b.categoryId, 10);
  if (!categoryId) throw new UserError("Please select a product category.");
  const sub = await mustExist(
    db, "SELECT `id`, `category_id` FROM `sub_category` WHERE `id` = ?", [text(b.subCategoryId)],
    "Please select a product sub category."
  );
  if (sub.category_id !== categoryId) throw new UserError("That sub category does not belong to the selected category.");
  const brand = await mustExist(db, "SELECT `id` FROM `brand` WHERE `id` = ?", [text(b.brandId)], "Please select a product brand.");
  const qualityId = parseInt(b.qualityId, 10);
  if (!QUALITIES.some((q) => q.id === qualityId)) throw new UserError("Please select the quality.");
  const wholeSale = money(b.wholeSale, "Wholesale price");

  const dup = await run(db, "SELECT `intid` FROM `product` WHERE `id` = ? LIMIT 1", [code]);
  if (dup.length && b.confirmDuplicate !== true) {
    throw new UserError("A product with this code already exists. Add another one anyway?", 409, { needsConfirm: true });
  }

  const name = NAMELESS_CATEGORIES.includes(categoryId) ? "" : text(b.name);
  const cols = ["id", "sub_category_id", "brand_id", "description", "Quality_id", "product_name"];
  const vals = [code, sub.id, brand.id, text(b.description), qualityId, name];
  if (wholeSale !== null) { cols.push("whole_sale"); vals.push(wholeSale); }

  const r = await run(
    db,
    `INSERT INTO \`product\` (${cols.map((c) => `\`${c}\``).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
    vals
  );
  await addLog(db, req, `New product ${code} added`);
  res.json({ success: true, intid: r.insertId });
});

// PUT /api/stock-manage/products/:intid
const updateProduct = handle("updateProduct", async (req, res, db) => {
  const old = await mustExist(db, "SELECT * FROM `product` WHERE `intid` = ?", [req.params.id], "Product not found.");
  const b = req.body;

  const brandId = b.brandId === undefined ? old.brand_id
    : (await mustExist(db, "SELECT `id` FROM `brand` WHERE `id` = ?", [text(b.brandId)], "Please select a product brand.")).id;
  const subCategoryId = b.subCategoryId === undefined ? old.sub_category_id
    : (await mustExist(db, "SELECT `id` FROM `sub_category` WHERE `id` = ?", [text(b.subCategoryId)], "Please select a product sub category.")).id;
  const wholeSale = money(b.wholeSale, "Wholesale price");

  const set = ["brand_id = ?", "sub_category_id = ?", "product_name = ?", "description = ?"];
  const vals = [brandId, subCategoryId,
    b.name === undefined ? old.product_name : text(b.name),
    b.description === undefined ? old.description : text(b.description)];
  if (wholeSale !== null) { set.push("whole_sale = ?"); vals.push(wholeSale); }
  vals.push(req.params.id);

  await run(db, `UPDATE \`product\` SET ${set.join(", ")} WHERE \`intid\` = ?`, vals);
  await addLog(db, req, `Product ${old.id} updated`);
  res.json({ success: true });
});

/* ───────────── LENS STOCK ───────────── */

const LENS_SELECT =
  "SELECT l.`lens_id`, l.`lens_code`, l.`lens_price`, l.`supplier_id`, sup.`Supplier_Name`, " +
  "(SELECT COUNT(*) FROM `invoice` i WHERE i.`lens_stock_lens_id` = l.`lens_id`) AS `used_count` " +
  "FROM `lens_stock` l INNER JOIN `supplier` sup ON sup.`supplier_id` = l.`supplier_id` ";

// GET /api/stock-manage/lens?q=&supplierId=
const listLens = handle("listLens", async (req, res, db) => {
  const where = [];
  const params = [];
  if (text(req.query.q)) {
    const like = `%${text(req.query.q)}%`;
    where.push("(l.`lens_id` LIKE ? OR l.`lens_code` LIKE ? OR sup.`Supplier_Name` LIKE ?)");
    params.push(like, like, like);
  }
  if (text(req.query.supplierId)) { where.push("l.`supplier_id` = ?"); params.push(text(req.query.supplierId)); }
  const rows = await run(
    db,
    LENS_SELECT + (where.length ? "WHERE " + where.join(" AND ") + " " : "") + "ORDER BY l.`lens_code` LIMIT 1000",
    params
  );
  res.json(rows);
});

// POST /api/stock-manage/lens
const addLens = handle("addLens", async (req, res, db) => {
  const b = req.body;
  const lensId = text(b.lensId);
  const code = text(b.code);
  if (!lensId) throw new UserError("Please enter a lens ID.");
  if (!code) throw new UserError("Please enter a lens code.");
  const price = money(b.price, "Lens price", { required: true });
  const supplier = await mustExist(db, "SELECT `supplier_id` FROM `supplier` WHERE `supplier_id` = ?", [text(b.supplierId)], "Please select a supplier.");

  const dup = await run(db, "SELECT `lens_id` FROM `lens_stock` WHERE `lens_id` = ?", [lensId]);
  if (dup.length) throw new UserError("This lens ID is already registered.", 409);

  await run(
    db,
    "INSERT INTO `lens_stock` (`lens_id`, `lens_code`, `lens_price`, `supplier_id`) VALUES (?, ?, ?, ?)",
    [lensId, code, price, supplier.supplier_id]
  );
  await addLog(db, req, `New lens ${lensId} added`);
  res.json({ success: true });
});

// PUT /api/stock-manage/lens/:id
const updateLens = handle("updateLens", async (req, res, db) => {
  await mustExist(db, "SELECT `lens_id` FROM `lens_stock` WHERE `lens_id` = ?", [req.params.id], "Lens not found.");
  const b = req.body;
  const code = text(b.code);
  if (!code) throw new UserError("Please enter a lens code.");
  const price = money(b.price, "Lens price", { required: true });
  const supplier = await mustExist(db, "SELECT `supplier_id` FROM `supplier` WHERE `supplier_id` = ?", [text(b.supplierId)], "Please select a supplier.");

  await run(
    db,
    "UPDATE `lens_stock` SET `lens_code` = ?, `lens_price` = ?, `supplier_id` = ? WHERE `lens_id` = ?",
    [code, price, supplier.supplier_id, req.params.id]
  );
  await addLog(db, req, `Lens ${req.params.id} updated`);
  res.json({ success: true });
});

// DELETE /api/stock-manage/lens/:id  (refused when an invoice already uses it)
const deleteLens = handle("deleteLens", async (req, res, db) => {
  await mustExist(db, "SELECT `lens_id` FROM `lens_stock` WHERE `lens_id` = ?", [req.params.id], "Lens not found.");
  const used = await run(db, "SELECT COUNT(*) AS c FROM `invoice` WHERE `lens_stock_lens_id` = ?", [req.params.id]);
  if (used[0].c > 0) {
    throw new UserError(`This lens is used on ${used[0].c} invoice(s) and cannot be deleted.`, 409);
  }
  await run(db, "DELETE FROM `lens_stock` WHERE `lens_id` = ?", [req.params.id]);
  await addLog(db, req, `Lens ${req.params.id} deleted`);
  res.json({ success: true });
});

/* ───────────── BRANDS & SUPPLIERS ───────────── */

const addBrand = handle("addBrand", async (req, res, db) => {
  const name = text(req.body.name);
  if (!name) throw new UserError("Please enter a brand name.");
  const dup = await run(db, "SELECT `id` FROM `brand` WHERE `brand_name` = ?", [name]);
  if (dup.length) throw new UserError("This brand is already registered.", 409);
  const r = await run(db, "INSERT INTO `brand` (`brand_name`) VALUES (?)", [name]);
  await addLog(db, req, `New brand ${name} added`);
  res.json({ success: true, id: r.insertId });
});

const updateBrand = handle("updateBrand", async (req, res, db) => {
  await mustExist(db, "SELECT `id` FROM `brand` WHERE `id` = ?", [req.params.id], "Brand not found.");
  const name = text(req.body.name);
  if (!name) throw new UserError("Please enter a brand name.");
  const dup = await run(db, "SELECT `id` FROM `brand` WHERE `brand_name` = ? AND `id` <> ?", [name, req.params.id]);
  if (dup.length) throw new UserError("This brand name is already registered.", 409);
  await run(db, "UPDATE `brand` SET `brand_name` = ? WHERE `id` = ?", [name, req.params.id]);
  await addLog(db, req, `Brand #${req.params.id} renamed to ${name}`);
  res.json({ success: true });
});

const deleteBrand = handle("deleteBrand", async (req, res, db) => {
  const old = await mustExist(db, "SELECT `id`, `brand_name` FROM `brand` WHERE `id` = ?", [req.params.id], "Brand not found.");
  const used = await run(db, "SELECT COUNT(*) AS c FROM `product` WHERE `brand_id` = ?", [req.params.id]);
  if (used[0].c > 0) throw new UserError(`${used[0].c} product(s) use this brand, so it cannot be deleted.`, 409);
  await run(db, "DELETE FROM `brand` WHERE `id` = ?", [req.params.id]);
  await addLog(db, req, `Brand ${old.brand_name} deleted`);
  res.json({ success: true });
});

const addSupplier = handle("addSupplier", async (req, res, db) => {
  const name = text(req.body.name);
  const companyName = text(req.body.companyName) || "General";
  if (!name) throw new UserError("Please enter a supplier name.");
  const dup = await run(db, "SELECT `supplier_id` FROM `supplier` WHERE `Supplier_Name` = ?", [name]);
  if (dup.length) throw new UserError("This supplier is already registered.", 409);

  let company = await run(db, "SELECT `id` FROM `company` WHERE `CompanyName` = ?", [companyName]);
  const companyId = company.length
    ? company[0].id
    : (await run(db, "INSERT INTO `company` (`CompanyName`) VALUES (?)", [companyName])).insertId;

  const r = await run(db, "INSERT INTO `supplier` (`company_id`, `Supplier_Name`) VALUES (?, ?)", [companyId, name]);
  await addLog(db, req, `New supplier ${name} added`);
  res.json({ success: true, id: r.insertId });
});

const deleteSupplier = handle("deleteSupplier", async (req, res, db) => {
  const old = await mustExist(db, "SELECT `supplier_id`, `Supplier_Name` FROM `supplier` WHERE `supplier_id` = ?", [req.params.id], "Supplier not found.");
  const [stock, lens] = await Promise.all([
    run(db, "SELECT COUNT(*) AS c FROM `stock` WHERE `supplier_supplier_id` = ?", [req.params.id]),
    run(db, "SELECT COUNT(*) AS c FROM `lens_stock` WHERE `supplier_id` = ?", [req.params.id]),
  ]);
  if (stock[0].c > 0 || lens[0].c > 0) {
    throw new UserError(
      `This supplier has ${stock[0].c} stock record(s) and ${lens[0].c} lens(es), so it cannot be deleted.`, 409
    );
  }
  await run(db, "DELETE FROM `supplier` WHERE `supplier_id` = ?", [req.params.id]);
  await addLog(db, req, `Supplier ${old.Supplier_Name} deleted`);
  res.json({ success: true });
});

module.exports = {
  getLookups,
  listStock, addStock, updateStock, deleteStock,
  listProducts, addProduct, updateProduct,
  listLens, addLens, updateLens, deleteLens,
  addBrand, updateBrand, deleteBrand,
  addSupplier, deleteSupplier,
};