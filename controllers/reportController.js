// controllers/reportController.js

const getAppDb = require("../db/appDb");

/**
 * Helper function to safely get database connection from session
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 * @returns {Object|null} Database connection or null if failed
 */
function getDbConnection(req, res) {
  try {
    // Check if session exists
    if (!req.session) {
      console.error("No session found in request");
      return null;
    }

    // Check if user exists in session
    if (!req.session.user) {
      console.error("No user found in session");
      return null;
    }

    // Check if db_name exists
    const dbName = req.session.user.db_name;
    if (!dbName) {
      console.error("db_name not found in session user");
      return null;
    }

    console.log(`Connecting to database: ${dbName}`);
    return getAppDb(dbName);
  } catch (error) {
    console.error("Error getting database connection:", error);
    return null;
  }
}

/* ======================================================================
 * SHARED REPORT HELPERS
 * ==================================================================== */

// Promise wrapper so every report query reads the same way
function q(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) =>
      err ? reject(err) : resolve(results),
    );
  });
}

const num = (v) => parseFloat(v) || 0;
const money = (v) => Math.round((num(v) + Number.EPSILON) * 100) / 100;

// invoice.subtotal is VARCHAR and may hold "76,600.00": strip commas BEFORE casting,
// otherwise MySQL cuts the number at the comma (76,600.00 -> 76).
const NET =
  "CAST(REPLACE(COALESCE(i.subtotal, '0'), ',', '') AS DECIMAL(15,2))";

/**
 * Sales vs collection per day, with one column per payment method.
 * Used by BOTH /daily-trend and /complete so the two can never disagree.
 * A day that has payments but no new invoices is still included (the old
 * "complete" query started from invoices and silently dropped those days,
 * so its daily collections did not add up to the monthly total).
 */
async function buildDailyTrend(db, startDate, endDate) {
  const [paymentMethods, dailySales, dailyCollection, dailyByMethod] =
    await Promise.all([
      q(
        db,
        `SELECT Payment_id, payment_name FROM payment_method ORDER BY Payment_id`,
      ),
      q(
        db,
        `SELECT DATE_FORMAT(DATE(i.date), '%Y-%m-%d') AS transaction_date,
        COALESCE(ROUND(SUM(${NET}), 2), 0) AS sales_amount,
        COUNT(*) AS invoice_count
   FROM invoice i
  WHERE DATE(i.date) BETWEEN ? AND ?
  GROUP BY DATE_FORMAT(DATE(i.date), '%Y-%m-%d')`,
        [startDate, endDate],
      ),
      q(
        db,
        `SELECT DATE_FORMAT(aph.date, '%Y-%m-%d') AS transaction_date,
              COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS total_amount,
              COUNT(*) AS payment_count
         FROM advance_payment_history aph
        WHERE aph.date BETWEEN ? AND ?
        GROUP BY DATE_FORMAT(aph.date, '%Y-%m-%d')`,
        [startDate, endDate],
      ),
      q(
        db,
        `SELECT DATE_FORMAT(aph.date, '%Y-%m-%d') AS transaction_date,
              aph.payment_method AS payment_method_id,
              COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS amount
         FROM advance_payment_history aph
        WHERE aph.date BETWEEN ? AND ?
        GROUP BY DATE_FORMAT(aph.date, '%Y-%m-%d'), aph.payment_method`,
        [startDate, endDate],
      ),
    ]);

  const dateMap = new Map();
  const emptyBreakdown = () => {
    const o = {};
    paymentMethods.forEach((pm) => (o[pm.payment_name] = 0));
    return o;
  };
  const ensureRow = (d) => {
    if (!dateMap.has(d)) {
      dateMap.set(d, {
        transaction_date: d,
        sales_amount: 0,
        invoice_count: 0,
        collected_amount: 0,
        payment_count: 0,
        payment_breakdown: emptyBreakdown(),
      });
    }
    return dateMap.get(d);
  };

  dailySales.forEach((s) => {
    const row = ensureRow(s.transaction_date);
    row.sales_amount = num(s.sales_amount);
    row.invoice_count = s.invoice_count;
  });
  dailyCollection.forEach((c) => {
    const row = ensureRow(c.transaction_date);
    row.collected_amount = num(c.total_amount);
    row.payment_count = c.payment_count;
  });
  dailyByMethod.forEach((r) => {
    const row = ensureRow(r.transaction_date);
    const m = paymentMethods.find(
      (pm) => pm.Payment_id === r.payment_method_id,
    );
    const name = m ? m.payment_name : `Method #${r.payment_method_id}`;
    row.payment_breakdown[name] = money(
      (row.payment_breakdown[name] || 0) + num(r.amount),
    );
  });

  const data = Array.from(dateMap.values()).sort((a, b) =>
    a.transaction_date < b.transaction_date ? -1 : 1,
  );
  return { paymentMethods: paymentMethods.map((p) => p.payment_name), data };
}

/**
 * Branch table. Sales (by invoice date + invoice_location) and collections
 * (by payment date + payment location) are separate subqueries joined on the
 * branch. An "Unassigned" row is added when some invoices have no/unknown
 * branch, so the branch rows always add up to the monthly totals.
 */
async function buildBranchBreakdown(db, startDate, endDate) {
  const rows = await q(
    db,
    `SELECT l.id AS location_id, l.location_name, l.branch_name,
            COALESCE(s.total_orders, 0)      AS total_orders,
            COALESCE(s.total_sales, 0)       AS total_sales,
            COALESCE(c.total_collection, 0)  AS total_collection,
            COALESCE(s.unique_customers, 0)  AS unique_customers
       FROM location l
       LEFT JOIN (
            SELECT i.invoice_location,
                   COUNT(DISTINCT i.invoice_id)      AS total_orders,
                   ROUND(SUM(${NET}), 2)              AS total_sales,
                   COUNT(DISTINCT i.customer_mobile) AS unique_customers
              FROM invoice i
             WHERE DATE(i.date) BETWEEN ? AND ?
             GROUP BY i.invoice_location
       ) s ON s.invoice_location = l.id
       LEFT JOIN (
            SELECT aph.location_id, ROUND(SUM(aph.paid_amount), 2) AS total_collection
              FROM advance_payment_history aph
             WHERE aph.date BETWEEN ? AND ?
             GROUP BY aph.location_id
       ) c ON c.location_id = l.id
      ORDER BY total_sales DESC`,
    [startDate, endDate, startDate, endDate],
  );

  const orphan = await q(
    db,
    `SELECT COUNT(DISTINCT i.invoice_id) AS total_orders,
            COALESCE(ROUND(SUM(${NET}), 2), 0) AS total_sales,
            COUNT(DISTINCT i.customer_mobile) AS unique_customers
       FROM invoice i
      WHERE DATE(i.date) BETWEEN ? AND ?
        AND (i.invoice_location IS NULL
             OR i.invoice_location NOT IN (SELECT id FROM location))`,
    [startDate, endDate],
  );
  if (orphan[0] && orphan[0].total_orders > 0) {
    rows.push({
      location_id: null,
      location_name: "Unassigned",
      branch_name: "Unassigned (no branch on invoice)",
      total_orders: orphan[0].total_orders,
      total_sales: num(orphan[0].total_sales),
      total_collection: 0,
      unique_customers: orphan[0].unique_customers,
    });
  }
  return rows.map((r) => ({
    ...r,
    total_sales: num(r.total_sales),
    total_collection: num(r.total_collection),
  }));
}

/**
 * What is STILL UNPAID on the invoices raised in this month, and what has been
 * paid on them so far (any date). This is the true "pending" figure.
 * (Sales minus this month's collections is NOT pending: this month's collections
 *  also include instalments for older invoices.)
 */
async function buildOutstanding(db, startDate, endDate, locationId) {
  const r = await q(
    db,
    `SELECT COALESCE(ROUND(SUM(GREATEST(t.net - t.paid, 0)), 2), 0) AS outstanding,
            COALESCE(ROUND(SUM(LEAST(t.paid, t.net)), 2), 0)       AS paid_on_month_invoices
       FROM (
            SELECT ${NET} AS net,
                   COALESCE((SELECT SUM(a.paid_amount)
                               FROM advance_payment_history a
                              WHERE a.invoice_invoice_id = i.invoice_id), 0) AS paid
              FROM invoice i
             WHERE DATE(i.date) BETWEEN ? AND ?${locationId ? " AND i.invoice_location = ?" : ""}
       ) t`,
    locationId ? [startDate, endDate, locationId] : [startDate, endDate],
  );
  return {
    outstanding: num(r[0] && r[0].outstanding),
    paidOnMonthInvoices: num(r[0] && r[0].paid_on_month_invoices),
  };
}

// CSV cell: always quote, double any quotes (names/branches can contain commas)
const csvCell = (v) =>
  `"${String(v === null || v === undefined ? "" : v).replace(/"/g, '""')}"`;

/**
 * Get monthly report summary
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getMonthlySummary = async (req, res) => {
  const db = getDbConnection(req, res);

  if (!db) {
    return res.status(401).json({
      success: false,
      error: "Session expired or database not configured. Please login again.",
    });
  }

  try {
    const { yearMonth } = req.query;

    if (!yearMonth) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required (format: YYYY-MM)",
      });
    }

    const range = getMonthRange(yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth must look like YYYY-MM (e.g. 2026-05)",
      });
    }
    const { startDate, endDate } = range;

    // 1) Total Sales (subtotal is the real invoice total; total_price is unused/0 in this schema)
    // NOTE: subtotal is stored as VARCHAR. If it ever contains a thousands-separator
    // comma (e.g. "76,600.00" instead of "76600.00"), MySQL's CAST(... AS DECIMAL)
    // silently truncates at the comma (76,600.00 -> 76) instead of erroring, which
    // undercounts totals. REPLACE strips any commas before the cast so this can't happen.
    const salesResult = await new Promise((resolve, reject) => {
      db.query(
        `SELECT COALESCE(ROUND(SUM(CAST(REPLACE(subtotal, ',', '') AS DECIMAL(15,2))), 2), 0) as totalSales 
                FROM invoice 
                WHERE DATE(date) BETWEEN ? AND ?`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    const totalSales = parseFloat(salesResult[0]?.totalSales) || 0;

    // 2) Total Orders count
    const ordersResult = await new Promise((resolve, reject) => {
      db.query(
        `SELECT COUNT(*) as orderCount 
                FROM invoice 
                WHERE DATE(date) BETWEEN ? AND ?`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    const totalOrdersCount = ordersResult[0]?.orderCount || 0;

    // 3) Total Cash Collection (advance_payment_history.date is a native DATE column)
    const collectionResult = await new Promise((resolve, reject) => {
      db.query(
        `SELECT COALESCE(ROUND(SUM(paid_amount), 2), 0) as totalCollected
                FROM advance_payment_history
                WHERE date BETWEEN ? AND ?`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    const totalCashCollected =
      parseFloat(collectionResult[0]?.totalCollected) || 0;

    // True pending = still unpaid on the invoices raised this month
    const { outstanding, paidOnMonthInvoices } = await buildOutstanding(
      db,
      startDate,
      endDate,
    );

    res.json({
      success: true,
      totalSales: money(totalSales),
      totalOrdersCount,
      totalCashCollected: money(totalCashCollected),
      differenceVsSales: money(totalCashCollected - totalSales),
      // new, unambiguous figures
      outstandingOnMonthInvoices: outstanding,
      paidOnMonthInvoices,
    });
  } catch (error) {
    console.error("Error in getMonthlySummary:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/**
 * Get payment method breakdown for monthly report
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getPaymentBreakdown = async (req, res) => {
  const db = getDbConnection(req, res);

  if (!db) {
    return res.status(401).json({
      success: false,
      error: "Session expired. Please login again.",
    });
  }

  try {
    const { yearMonth } = req.query;

    if (!yearMonth) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required",
      });
    }

    const range = getMonthRange(yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth must look like YYYY-MM (e.g. 2026-05)",
      });
    }
    const { startDate, endDate } = range;

    const results = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
                    pm.payment_name AS payment_method_name,
                    COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS total_amount,
                    COUNT(DISTINCT aph.idadvance_payment_history) AS transaction_count,
                    COUNT(DISTINCT aph.invoice_invoice_id) AS invoice_count
                FROM advance_payment_history aph
                INNER JOIN payment_method pm ON aph.payment_method = pm.Payment_id
                WHERE aph.date BETWEEN ? AND ?
                GROUP BY pm.Payment_id, pm.payment_name
                ORDER BY total_amount DESC`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    res.json({
      success: true,
      data: results,
    });
  } catch (error) {
    console.error("Error in getPaymentBreakdown:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/**
 * Get daily trend (sales vs collection), broken down by EVERY payment method.
 * Columns are driven by the payment_method table, so new methods appear automatically.
 */
exports.getDailyTrend = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth must look like YYYY-MM (e.g. 2026-05)",
      });
    }
    const { paymentMethods, data } = await buildDailyTrend(
      db,
      range.startDate,
      range.endDate,
    );
    res.json({ success: true, paymentMethods, data });
  } catch (error) {
    console.error("Error in getDailyTrend:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/**
 * Get branch-wise breakdown for monthly report (see buildBranchBreakdown).
 */
exports.getBranchBreakdown = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth must look like YYYY-MM (e.g. 2026-05)",
      });
    }
    const data = await buildBranchBreakdown(db, range.startDate, range.endDate);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getBranchBreakdown:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/**
 * Get complete monthly report with all metrics
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getCompleteMonthlyReport = async (req, res) => {
  const db = getDbConnection(req, res);

  if (!db) {
    return res.status(401).json({
      success: false,
      error: "Session expired. Please login again.",
    });
  }

  try {
    const { yearMonth } = req.query;

    if (!yearMonth) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required (format: YYYY-MM)",
      });
    }

    const range = getMonthRange(yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth must look like YYYY-MM (e.g. 2026-05)",
      });
    }
    const { startDate, endDate } = range;

    // Execute all queries in parallel
    const [
      salesResult,
      ordersResult,
      collectionResult,
      paymentBreakdown,
      branchBreakdown,
      dailyTrend,
      pendingInvoices,
      outstandingInfo,
    ] = await Promise.all([
      // Total Sales
      new Promise((resolve, reject) => {
        db.query(
          `SELECT COALESCE(ROUND(SUM(CAST(REPLACE(subtotal, ',', '') AS DECIMAL(15,2))), 2), 0) as totalSales 
                    FROM invoice 
                    WHERE DATE(date) BETWEEN ? AND ?`,
          [startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // Total Orders
      new Promise((resolve, reject) => {
        db.query(
          `SELECT COUNT(*) as orderCount 
                    FROM invoice 
                    WHERE DATE(date) BETWEEN ? AND ?`,
          [startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // Total Collection
      new Promise((resolve, reject) => {
        db.query(
          `SELECT COALESCE(ROUND(SUM(paid_amount), 2), 0) as totalCollected
                    FROM advance_payment_history
                    WHERE date BETWEEN ? AND ?`,
          [startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // Payment Breakdown
      new Promise((resolve, reject) => {
        db.query(
          `SELECT 
                        pm.payment_name AS payment_method_name,
                        COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS total_amount,
                        COUNT(DISTINCT aph.invoice_invoice_id) AS invoice_count
                    FROM advance_payment_history aph
                    INNER JOIN payment_method pm ON aph.payment_method = pm.Payment_id
                    WHERE aph.date BETWEEN ? AND ?
                    GROUP BY pm.Payment_id, pm.payment_name
                    ORDER BY total_amount DESC`,
          [startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // Branch Breakdown (shared helper - includes an "Unassigned" row so branches add up)
      buildBranchBreakdown(db, startDate, endDate),

      // Daily Trend (shared helper - same numbers as /daily-trend)
      buildDailyTrend(db, startDate, endDate).then((r) => r.data),

      // Pending Invoices
      new Promise((resolve, reject) => {
        db.query(
          `SELECT 
                        i.invoice_id,
                        CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(15,2)) as total_price,
                        COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) as paid_amount,
                        (CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(15,2)) - COALESCE(ROUND(SUM(aph.paid_amount), 2), 0)) as pending_amount,
                        c.name as customer_name,
                        c.mobile
                    FROM invoice i
                    LEFT JOIN advance_payment_history aph ON aph.invoice_invoice_id = i.invoice_id
                    LEFT JOIN customer c ON c.mobile = i.customer_mobile
                    WHERE DATE(i.date) BETWEEN ? AND ?
                    AND i.payment_status_id = 1
                    GROUP BY i.invoice_id, i.subtotal, c.name, c.mobile
                    HAVING pending_amount > 0
                    ORDER BY pending_amount DESC
                    LIMIT 20`,
          [startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // What is still unpaid on this month's invoices
      buildOutstanding(db, startDate, endDate),
    ]);

    const totalSales = parseFloat(salesResult[0]?.totalSales) || 0;
    const totalOrdersCount = ordersResult[0]?.orderCount || 0;
    const totalCashCollected =
      parseFloat(collectionResult[0]?.totalCollected) || 0;

    res.json({
      success: true,
      data: {
        summary: {
          totalSales,
          totalOrdersCount,
          totalCashCollected,
          averageOrderValue:
            totalOrdersCount > 0 ? totalSales / totalOrdersCount : 0,
          collectionRate:
            totalSales > 0 ? (totalCashCollected / totalSales) * 100 : 0,
          pendingAmount: outstandingInfo.outstanding,
          paidOnMonthInvoices: outstandingInfo.paidOnMonthInvoices,
          variance: totalCashCollected - totalSales,
          variancePercentage:
            totalSales > 0
              ? ((totalCashCollected - totalSales) / totalSales) * 100
              : 0,
        },
        paymentBreakdown: paymentBreakdown,
        branchBreakdown: branchBreakdown,
        dailyTrend: dailyTrend,
        pendingInvoices: pendingInvoices,
      },
    });
  } catch (error) {
    console.error("Error in getCompleteMonthlyReport:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/**
 * Export monthly report to CSV
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.exportMonthlyReport = async (req, res) => {
  const db = getDbConnection(req, res);

  if (!db) {
    return res.status(401).json({
      success: false,
      error: "Session expired. Please login again.",
    });
  }

  try {
    const { yearMonth, format = "csv" } = req.query;

    if (!yearMonth) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required",
      });
    }

    const range = getMonthRange(yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth must look like YYYY-MM (e.g. 2026-05)",
      });
    }
    const { startDate, endDate } = range;

    const invoices = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
                    i.invoice_id,
                    i.date as invoice_date,
                    c.name as customer_name,
                    c.mobile,
                    CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(15,2)) as total_price,
                    COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) as paid_amount,
                    (CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(15,2)) - COALESCE(ROUND(SUM(aph.paid_amount), 2), 0)) as pending_amount,
                    i.payment_status_id,
                    ps.status_name as payment_status,
                    l.branch_name,
                    l.location_name
                FROM invoice i
                LEFT JOIN customer c ON c.mobile = i.customer_mobile
                LEFT JOIN advance_payment_history aph ON aph.invoice_invoice_id = i.invoice_id
                LEFT JOIN payment_status ps ON ps.id = i.payment_status_id
                LEFT JOIN location l ON l.id = i.invoice_location
                WHERE DATE(i.date) BETWEEN ? AND ?
                GROUP BY i.invoice_id, i.date, c.name, c.mobile, i.subtotal, 
                         i.payment_status_id, ps.status_name, l.branch_name, l.location_name
                ORDER BY i.date DESC`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    if (format === "csv") {
      // Set CSV headers
      res.setHeader("Content-Type", "text/csv");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename=monthly_report_${yearMonth}.csv`,
      );

      // Create CSV content
      const headers = [
        "Invoice ID",
        "Date",
        "Customer Name",
        "Mobile",
        "Total Amount",
        "Paid Amount",
        "Pending Amount",
        "Payment Status",
        "Branch",
      ];
      const csvRows = [headers.map(csvCell)];

      invoices.forEach((inv) => {
        csvRows.push(
          [
            inv.invoice_id,
            inv.invoice_date,
            inv.customer_name || "N/A",
            inv.mobile || "N/A",
            money(inv.total_price),
            money(inv.paid_amount),
            money(inv.pending_amount),
            inv.payment_status || "Unknown",
            inv.branch_name || inv.location_name || "N/A",
          ].map(csvCell),
        );
      });

      // BOM so Excel opens UTF-8 (Sinhala/Tamil names) correctly
      const csvContent =
        "\uFEFF" + csvRows.map((row) => row.join(",")).join("\r\n");
      res.send(csvContent);
    } else {
      res.json({
        success: true,
        data: invoices,
      });
    }
  } catch (error) {
    console.error("Error in exportMonthlyReport:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/* ======================================================================
 * EXPENSES / WALLET / PETTY CASH REPORT SECTIONS
 * ====================================================================== */

const PETTY_CASH_DEPOSIT = 1;
const PETTY_CASH_WITHDRAW = 2;

function runQuery(db, sql, params = []) {
  return new Promise((resolve, reject) => {
    db.query(sql, params, (err, results) =>
      err ? reject(err) : resolve(results),
    );
  });
}

// "2026-05" -> { startDate, endDate }  (null if the format is wrong)
function getMonthRange(yearMonth) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(yearMonth || "")) return null;
  const [year, month] = yearMonth.split("-");
  const lastDay = new Date(Number(year), Number(month), 0).getDate();
  return {
    startDate: `${year}-${month}-01`,
    endDate: `${year}-${month}-${String(lastDay).padStart(2, "0")}`,
  };
}

const toNum = (v) => parseFloat(v) || 0;
const round2 = (v) => Math.round((toNum(v) + Number.EPSILON) * 100) / 100;

// ---------- 1) EXPENSES ----------
async function buildExpensesData(db, startDate, endDate) {
  const items = await runQuery(
    db,
    `SELECT
        ri.report_item_id,
        DATE_FORMAT(dr.date, '%Y-%m-%d') AS expense_date,
        ri.description,
        COALESCE(ri.amount, 0) AS amount,
        dr.location_id,
        COALESCE(l.branch_name, l.location_name) AS branch_name,
        TRIM(CONCAT_WS(' ', u.fname, u.lname)) AS recorded_by
     FROM report_item ri
     INNER JOIN daily_report dr ON dr.report_id = ri.daily_report_report_id
     LEFT JOIN location l ON l.id = dr.location_id
     LEFT JOIN users u ON u.id = dr.users_id
     WHERE dr.date BETWEEN ? AND ?
     ORDER BY dr.date DESC, ri.report_item_id DESC`,
    [startDate, endDate],
  );

  const byDay = {};
  const byBranch = {};
  let total = 0;

  const cleanItems = items.map((r) => {
    const amount = toNum(r.amount);
    total += amount;

    byDay[r.expense_date] = (byDay[r.expense_date] || 0) + amount;

    const key = r.location_id;
    if (!byBranch[key]) {
      byBranch[key] = {
        location_id: key,
        branch_name: r.branch_name || `Location #${key}`,
        total: 0,
        count: 0,
      };
    }
    byBranch[key].total += amount;
    byBranch[key].count += 1;

    return {
      report_item_id: r.report_item_id,
      expense_date: r.expense_date,
      description: r.description,
      amount: round2(amount),
      branch_name: r.branch_name || `Location #${r.location_id}`,
      recorded_by: r.recorded_by || "-",
    };
  });

  return {
    summary: { totalExpenses: round2(total), expenseCount: cleanItems.length },
    byDay: Object.keys(byDay)
      .sort()
      .map((d) => ({ date: d, total: round2(byDay[d]) })),
    byBranch: Object.values(byBranch)
      .map((b) => ({ ...b, total: round2(b.total) }))
      .sort((a, b) => b.total - a.total),
    items: cleanItems,
  };
}

// ---------- 2) PETTY CASH ----------
async function buildPettyCashData(db, startDate, endDate) {
  const [balances, history] = await Promise.all([
    runQuery(
      db,
      `SELECT l.id AS location_id,
              COALESCE(l.branch_name, l.location_name) AS branch_name,
              COALESCE(SUM(pw.petty_cash_ballance), 0) AS balance
       FROM location l
       LEFT JOIN petty_cash_wallet pw ON pw.location_id = l.id
       GROUP BY l.id, l.branch_name, l.location_name
       ORDER BY l.id`,
    ),
    runQuery(
      db,
      `SELECT
          h.petty_cash_history_id,
          DATE_FORMAT(h.date, '%Y-%m-%d') AS txn_date,
          TIME_FORMAT(h.time, '%H:%i') AS txn_time,
          h.petty_cash_status_petty_cash_status_id AS status_id,
          s.pc_status AS status_name,
          COALESCE(h.amount, 0) AS amount,
          h.location_id,
          COALESCE(l.branch_name, l.location_name) AS branch_name,
          COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.fname, u.lname)), ''), u.username) AS done_by
       FROM petty_cash_history h
       INNER JOIN petty_cash_status s ON s.petty_cash_status_id = h.petty_cash_status_petty_cash_status_id
       LEFT JOIN users u ON u.id = h.users_id
       LEFT JOIN location l ON l.id = h.location_id
       WHERE h.date BETWEEN ? AND ?
       ORDER BY h.date DESC, h.time DESC, h.petty_cash_history_id DESC`,
      [startDate, endDate],
    ),
  ]);

  let totalDeposits = 0;
  let totalWithdrawals = 0;
  const perBranch = {};

  balances.forEach((b) => {
    perBranch[b.location_id] = {
      location_id: b.location_id,
      branch_name: b.branch_name,
      balance: round2(b.balance),
      deposits: 0,
      withdrawals: 0,
    };
  });

  const transactions = history.map((h) => {
    const amount = toNum(h.amount);
    const branch = perBranch[h.location_id];
    if (h.status_id === PETTY_CASH_DEPOSIT) {
      totalDeposits += amount;
      if (branch) branch.deposits += amount;
    } else if (h.status_id === PETTY_CASH_WITHDRAW) {
      totalWithdrawals += amount;
      if (branch) branch.withdrawals += amount;
    }
    return {
      id: h.petty_cash_history_id,
      date: h.txn_date,
      time: h.txn_time,
      type: h.status_id === PETTY_CASH_WITHDRAW ? "Withdraw" : "Deposit",
      amount: round2(amount),
      branch_name: h.branch_name || `Location #${h.location_id}`,
      done_by: h.done_by || "-",
    };
  });

  const branches = Object.values(perBranch).map((b) => ({
    ...b,
    deposits: round2(b.deposits),
    withdrawals: round2(b.withdrawals),
  }));

  return {
    summary: {
      totalDeposits: round2(totalDeposits),
      totalWithdrawals: round2(totalWithdrawals),
      netChange: round2(totalDeposits - totalWithdrawals),
      currentBalance: round2(branches.reduce((sum, b) => sum + b.balance, 0)),
    },
    branches,
    transactions,
  };
}

// ---------- 3) WALLET (profit wallet) ----------
async function buildWalletData(db, startDate, endDate, expensesData) {
  const [balances, dailyEarned, branchEarned] = await Promise.all([
    runQuery(
      db,
      `SELECT l.id AS location_id,
              COALESCE(l.branch_name, l.location_name) AS branch_name,
              COALESCE(SUM(w.amount), 0) AS balance
       FROM location l
       LEFT JOIN wallet w ON w.location_id = l.id
       GROUP BY l.id, l.branch_name, l.location_name
       ORDER BY l.id`,
    ),
    runQuery(
      db,
      `SELECT DATE_FORMAT(aph.date, '%Y-%m-%d') AS day,
              COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS earned,
              COUNT(*) AS payment_count
       FROM advance_payment_history aph
       WHERE aph.date BETWEEN ? AND ?
     GROUP BY DATE_FORMAT(aph.date, '%Y-%m-%d')
       ORDER BY aph.date`,
      [startDate, endDate],
    ),
    runQuery(
      db,
      `SELECT aph.location_id, COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS earned
       FROM advance_payment_history aph
       WHERE aph.date BETWEEN ? AND ?
       GROUP BY aph.location_id`,
      [startDate, endDate],
    ),
  ]);

  const expenseByDay = {};
  expensesData.byDay.forEach((d) => (expenseByDay[d.date] = d.total));
  const expenseByBranch = {};
  expensesData.byBranch.forEach(
    (b) => (expenseByBranch[b.location_id] = b.total),
  );

  const earnedByBranch = {};
  branchEarned.forEach(
    (r) => (earnedByBranch[r.location_id] = toNum(r.earned)),
  );

  // one row per day that has earnings OR expenses
  const dayMap = {};
  dailyEarned.forEach((r) => {
    dayMap[r.day] = {
      date: r.day,
      earned: toNum(r.earned),
      payment_count: r.payment_count,
      expenses: 0,
    };
  });
  Object.keys(expenseByDay).forEach((d) => {
    if (!dayMap[d])
      dayMap[d] = { date: d, earned: 0, payment_count: 0, expenses: 0 };
    dayMap[d].expenses = expenseByDay[d];
  });

  const daily = Object.values(dayMap)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .map((d) => ({
      date: d.date,
      earned: round2(d.earned),
      payment_count: d.payment_count,
      expenses: round2(d.expenses),
      net: round2(d.earned - d.expenses),
    }));

  const branches = balances.map((b) => {
    const earned = earnedByBranch[b.location_id] || 0;
    const expenses = expenseByBranch[b.location_id] || 0;
    return {
      location_id: b.location_id,
      branch_name: b.branch_name,
      earned: round2(earned),
      expenses: round2(expenses),
      net: round2(earned - expenses),
      current_balance: round2(b.balance),
    };
  });

  const totalEarned = daily.reduce((s, d) => s + d.earned, 0);
  const totalExpenses = daily.reduce((s, d) => s + d.expenses, 0);

  return {
    summary: {
      totalEarned: round2(totalEarned),
      totalExpenses: round2(totalExpenses),
      netProfit: round2(totalEarned - totalExpenses),
      currentBalance: round2(
        branches.reduce((s, b) => s + b.current_balance, 0),
      ),
    },
    daily,
    branches,
  };
}

// ---------- ROUTE HANDLERS ----------
exports.getExpensesReport = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required (format: YYYY-MM)",
      });
    }
    const data = await buildExpensesData(db, range.startDate, range.endDate);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getExpensesReport:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

exports.getPettyCashReport = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required (format: YYYY-MM)",
      });
    }
    const data = await buildPettyCashData(db, range.startDate, range.endDate);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getPettyCashReport:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

exports.getWalletReport = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required (format: YYYY-MM)",
      });
    }
    const expenses = await buildExpensesData(
      db,
      range.startDate,
      range.endDate,
    );
    const data = await buildWalletData(
      db,
      range.startDate,
      range.endDate,
      expenses,
    );
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getWalletReport:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

// One call that returns all three sections (used by the report page)
exports.getCashSections = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range) {
      return res.status(400).json({
        success: false,
        error: "yearMonth parameter is required (format: YYYY-MM)",
      });
    }
    const expenses = await buildExpensesData(
      db,
      range.startDate,
      range.endDate,
    );
    const [wallet, pettyCash] = await Promise.all([
      buildWalletData(db, range.startDate, range.endDate, expenses),
      buildPettyCashData(db, range.startDate, range.endDate),
    ]);
    res.json({ success: true, data: { expenses, wallet, pettyCash } });
  } catch (error) {
    console.error("Error in getCashSections:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/* ======================================================================
 * COLLECTED PAYMENTS - every payment received in a date range, invoice by invoice
 * GET /api/monthly-report/collected-payments?from=YYYY-MM-DD&to=YYYY-MM-DD[&methodId=1]
 * ====================================================================== */
const isIsoDate = (s) =>
  /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !isNaN(new Date(s + "T00:00:00"));

exports.getCollectedPayments = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db) {
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  }
  try {
    const { from, to } = req.query;
    if (!isIsoDate(from) || !isIsoDate(to)) {
      return res.status(400).json({
        success: false,
        error: "Both 'from' and 'to' dates are required (format: YYYY-MM-DD)",
      });
    }
    if (from > to) {
      return res.status(400).json({
        success: false,
        error: "The 'From' date must be on or before the 'To' date.",
      });
    }
    const days = (new Date(to) - new Date(from)) / 86400000;
    if (days > 366) {
      return res.status(400).json({
        success: false,
        error: "Please choose a date range of one year or less.",
      });
    }

    // optional payment method filter
    const params = [from, to];
    let methodSql = "";
    if (req.query.methodId !== undefined && req.query.methodId !== "") {
      const methodId = Number(req.query.methodId);
      if (!/^\d+$/.test(String(req.query.methodId))) {
        return res
          .status(400)
          .json({ success: false, error: "Invalid payment method." });
      }
      methodSql = " AND aph.payment_method = ?";
      params.push(methodId);
    }

    const [rows, methods] = await Promise.all([
      runQuery(
        db,
        `SELECT
            aph.idadvance_payment_history AS payment_id,
            DATE_FORMAT(aph.date, '%Y-%m-%d') AS pay_date,
            TIME_FORMAT(aph.time, '%H:%i') AS pay_time,
            aph.invoice_invoice_id AS invoice_id,
            COALESCE(aph.paid_amount, 0) AS amount,
            aph.payment_method AS payment_method_id,
            COALESCE(pm.payment_name, CONCAT('Method #', aph.payment_method)) AS payment_method_name,
            aph.payment_info,
            c.name AS customer_name,
            c.mobile AS customer_mobile,
            COALESCE(l.branch_name, l.location_name) AS branch_name,
            CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(15,2)) AS invoice_total,
            (SELECT COALESCE(SUM(a2.paid_amount), 0)
               FROM advance_payment_history a2
              WHERE a2.invoice_invoice_id = aph.invoice_invoice_id) AS invoice_paid_total
         FROM advance_payment_history aph
         LEFT JOIN payment_method pm ON pm.Payment_id = aph.payment_method
         LEFT JOIN invoice i ON i.invoice_id = aph.invoice_invoice_id
         LEFT JOIN customer c ON c.mobile = i.customer_mobile
         LEFT JOIN location l ON l.id = aph.location_id
         WHERE aph.date BETWEEN ? AND ?${methodSql}
         ORDER BY aph.date DESC, aph.time DESC, aph.idadvance_payment_history DESC`,
        params,
      ),
      runQuery(
        db,
        "SELECT Payment_id AS id, payment_name AS name FROM payment_method ORDER BY Payment_id",
      ),
    ]);

    const invoices = new Set();
    const byMethod = {};
    let total = 0;

    const payments = rows.map((r) => {
      const amount = toNum(r.amount);
      total += amount;
      invoices.add(r.invoice_id);
      const key = r.payment_method_name;
      if (!byMethod[key]) byMethod[key] = { method: key, total: 0, count: 0 };
      byMethod[key].total += amount;
      byMethod[key].count += 1;
      return {
        payment_id: r.payment_id,
        date: r.pay_date,
        time: r.pay_time,
        invoice_id: r.invoice_id,
        amount: round2(amount),
        payment_method: r.payment_method_name,
        payment_info: r.payment_info || "",
        customer_name: r.customer_name || "-",
        customer_mobile: r.customer_mobile || "",
        branch_name: r.branch_name || "-",
        invoice_total: round2(r.invoice_total),
        invoice_paid_total: round2(r.invoice_paid_total),
      };
    });

    res.json({
      success: true,
      data: {
        from,
        to,
        summary: {
          totalCollected: round2(total),
          paymentCount: payments.length,
          invoiceCount: invoices.size,
        },
        byMethod: Object.values(byMethod)
          .map((m) => ({ ...m, total: round2(m.total) }))
          .sort((a, b) => b.total - a.total),
        methods,
        payments,
      },
    });
  } catch (error) {
    console.error("Error in getCollectedPayments:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

/* ======================================================================
 * SIMPLE REPORTS (new report page) - one branch or all branches
 *   GET /api/monthly-report/simple-month?yearMonth=YYYY-MM&locationId=mine|all|<id>
 *   GET /api/monthly-report/simple-day?date=YYYY-MM-DD&locationId=mine|all|<id>
 * Same numbers as the printed LensMate Monthly / Daily PDF reports.
 * ==================================================================== */
const CASH_METHOD_ID = 1;

// "mine" = branch of the logged-in user, "all"/"" = every branch, number = that branch
// returns { loc: number|null } or { error }
function resolveLocation(req) {
  const v = req.query.locationId;
  if (v === undefined || v === "" || v === "all") return { loc: null };
  if (v === "mine") {
    const mine =
      req.session && req.session.user && Number(req.session.user.location_id);
    return { loc: mine || null };
  }
  if (!/^\d+$/.test(String(v))) return { error: "Invalid branch." };
  return { loc: Number(v) };
}

// " AND <col> = ?" + its parameter, or nothing when "all branches"
const byLoc = (col, loc) => ({
  sql: loc ? ` AND ${col} = ?` : "",
  params: loc ? [loc] : [],
});

// A branch's GRN = a GRN that has stock received into that branch
const grnLocSql = (loc) =>
  loc
    ? " AND EXISTS (SELECT 1 FROM stock s WHERE s.GRN_GRN_ID = g.GRN_ID AND s.location_id = ?)"
    : "";

async function fetchBranches(db) {
  return q(
    db,
    "SELECT id, COALESCE(branch_name, location_name) AS name FROM location ORDER BY id",
  );
}

// today's balances are always "right now"
async function fetchBalances(db, loc) {
  const pc = byLoc("location_id", loc);
  const [petty, wallet] = await Promise.all([
    q(
      db,
      `SELECT COALESCE(SUM(petty_cash_ballance), 0) AS v FROM petty_cash_wallet WHERE 1=1${pc.sql}`,
      pc.params,
    ),
    q(
      db,
      `SELECT COALESCE(SUM(amount), 0) AS v FROM wallet WHERE 1=1${pc.sql}`,
      pc.params,
    ),
  ]);
  return { pettyBalance: money(petty[0].v), walletBalance: money(wallet[0].v) };
}

exports.getSimpleMonth = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db)
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  try {
    const range = getMonthRange(req.query.yearMonth);
    if (!range)
      return res
        .status(400)
        .json({ success: false, error: "Month must look like YYYY-MM." });
    const l = resolveLocation(req);
    if (l.error)
      return res.status(400).json({ success: false, error: l.error });
    const loc = l.loc;
    const { startDate, endDate } = range;
    const year = req.query.yearMonth.slice(0, 4);
    const yStart = `${year}-01-01`;
    const yEnd = `${year}-12-31`;

    const iL = byLoc("i.invoice_location", loc); // invoices
    const aL = byLoc("aph.location_id", loc); // payments
    const dL = byLoc("dr.location_id", loc); // expense reports
    const hL = byLoc("h.location_id", loc); // petty cash / wallet history
    const gL = grnLocSql(loc);
    const P = (a, b, ...extra) => [a, b, ...extra];

    const [
      branches,
      salesByDay,
      collectedByDay,
      paymentByDay,
      byMethod,
      expenseItems,
      pettyRows,
      walletRows,
      grnByDay,
      balances,
      unpaid,
      ySales,
      yCollected,
      yExpenses,
      yGrn,
    ] = await Promise.all([
      fetchBranches(db),
      q(
        db,
        `SELECT DATE_FORMAT(DATE(i.date), '%Y-%m-%d') AS d, COUNT(*) AS orders,
                    COALESCE(ROUND(SUM(${NET}), 2), 0) AS sales
               FROM invoice i WHERE DATE(i.date) BETWEEN ? AND ?${iL.sql} GROUP BY DATE_FORMAT(DATE(i.date), '%Y-%m-%d')`,
        P(startDate, endDate, ...iL.params),
      ),
      // Daily total collections
      q(
        db,
        `SELECT
              DATE_FORMAT(aph.date, '%Y-%m-%d') AS d,
              COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS collected
              FROM advance_payment_history aph
               WHERE aph.date BETWEEN ? AND ?${aL.sql}
               GROUP BY DATE_FORMAT(aph.date, '%Y-%m-%d')
               ORDER BY d`,
        P(startDate, endDate, ...aL.params),
      ),
      q(
        db,
        `SELECT
          DATE_FORMAT(aph.date, '%Y-%m-%d') AS d,
          COALESCE(pm.payment_name, CONCAT('Method #', aph.payment_method)) AS method,
          COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS total
       FROM advance_payment_history aph
       LEFT JOIN payment_method pm
              ON pm.Payment_id = aph.payment_method
       WHERE aph.date BETWEEN ? AND ?${aL.sql}
       GROUP BY aph.date, aph.payment_method, pm.payment_name
       ORDER BY aph.date, aph.payment_method`,
        P(startDate, endDate, ...aL.params),
      ),
      q(
        db,
        `SELECT COALESCE(pm.payment_name, CONCAT('Method #', aph.payment_method)) AS method,
                    COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS total, COUNT(*) AS payments
               FROM advance_payment_history aph
               LEFT JOIN payment_method pm ON pm.Payment_id = aph.payment_method
              WHERE aph.date BETWEEN ? AND ?${aL.sql}
              GROUP BY aph.payment_method, pm.payment_name ORDER BY total DESC`,
        P(startDate, endDate, ...aL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(dr.date, '%Y-%m-%d') AS d, ri.description, COALESCE(ri.amount, 0) AS amount
               FROM report_item ri JOIN daily_report dr ON dr.report_id = ri.daily_report_report_id
              WHERE dr.date BETWEEN ? AND ?${dL.sql} ORDER BY dr.date, ri.report_item_id`,
        P(startDate, endDate, ...dL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(h.date, '%Y-%m-%d') AS d, TIME_FORMAT(h.time, '%H:%i') AS t,
                    h.petty_cash_status_petty_cash_status_id AS status_id, COALESCE(h.amount, 0) AS amount,
                    COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.fname, u.lname)), ''), u.username) AS who
               FROM petty_cash_history h LEFT JOIN users u ON u.id = h.users_id
              WHERE h.date BETWEEN ? AND ?${hL.sql} ORDER BY h.date, h.time, h.petty_cash_history_id`,
        P(startDate, endDate, ...hL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(h.date, '%Y-%m-%d') AS d, TIME_FORMAT(h.time, '%H:%i') AS t,
                    COALESCE(h.amount, 0) AS amount,
                    COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.fname, u.lname)), ''), u.username) AS who
               FROM wallet_history h LEFT JOIN users u ON u.id = h.users_id
              WHERE h.date BETWEEN ? AND ?${hL.sql} ORDER BY h.date, h.time, h.id`,
        P(startDate, endDate, ...hL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(g.grn_date, '%Y-%m-%d') AS d, COUNT(*) AS grns, COALESCE(SUM(g.grn_amount), 0) AS cost
               FROM grn g WHERE g.grn_date BETWEEN ? AND ?${gL} GROUP BY DATE_FORMAT(g.grn_date, '%Y-%m-%d')`,
        P(startDate, endDate, ...(loc ? [loc] : [])),
      ),
      fetchBalances(db, loc),
      buildOutstanding(db, startDate, endDate, loc),
      // ----- the year table -----
      q(
        db,
        `SELECT DATE_FORMAT(DATE(i.date), '%m') AS m, COUNT(*) AS orders,
                    COALESCE(ROUND(SUM(${NET}), 2), 0) AS sales
               FROM invoice i WHERE DATE(i.date) BETWEEN ? AND ?${iL.sql} GROUP BY DATE_FORMAT(DATE(i.date), '%m')`,
        P(yStart, yEnd, ...iL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(aph.date, '%m') AS m, COALESCE(ROUND(SUM(aph.paid_amount), 2), 0) AS collected
               FROM advance_payment_history aph WHERE aph.date BETWEEN ? AND ?${aL.sql} GROUP BY DATE_FORMAT(aph.date, '%m')`,
        P(yStart, yEnd, ...aL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(dr.date, '%m') AS m, COALESCE(SUM(ri.amount), 0) AS expenses
               FROM report_item ri JOIN daily_report dr ON dr.report_id = ri.daily_report_report_id
              WHERE dr.date BETWEEN ? AND ?${dL.sql} GROUP BY DATE_FORMAT(dr.date, '%m')`,
        P(yStart, yEnd, ...dL.params),
      ),
      q(
        db,
        `SELECT DATE_FORMAT(g.grn_date, '%m') AS m, COUNT(*) AS grns, COALESCE(SUM(g.grn_amount), 0) AS cost
               FROM grn g WHERE g.grn_date BETWEEN ? AND ?${gL} GROUP BY DATE_FORMAT(g.grn_date, '%m')`,
        P(yStart, yEnd, ...(loc ? [loc] : [])),
      ),
    ]);

    // ----- day by day -----
    const dayMap = new Map();
    const day = (d) => {
      if (!dayMap.has(d)) {
        dayMap.set(d, {
          date: d,
          orders: 0,
          sales: 0,
          collected: 0,
          expenses: 0,
          paymentBreakdown: {},
          grns: 0,
          grnCost: 0,
        });
      }

      return dayMap.get(d);
    };
    salesByDay.forEach((r) => {
      const x = day(r.d);
      x.orders = r.orders;
      x.sales = num(r.sales);
    });
    collectedByDay.forEach((r) => {
      day(r.d).collected = num(r.collected);
    });
    // Add daily payment totals by payment method
    paymentByDay.forEach((r) => {
      const x = day(r.d);

      x.paymentBreakdown[r.method] = money(
        (x.paymentBreakdown[r.method] || 0) + num(r.total),
      );
    });
    expenseItems.forEach((r) => {
      day(r.d).expenses += num(r.amount);
    });
    grnByDay.forEach((r) => {
      const x = day(r.d);
      x.grns = r.grns;
      x.grnCost = num(r.cost);
    });
    const days = Array.from(dayMap.values())
      .sort((a, b) => (a.date < b.date ? -1 : 1))
      .map((d) => ({
        ...d,
        sales: money(d.sales),
        collected: money(d.collected),
        expenses: money(d.expenses),
        grnCost: money(d.grnCost),
      }));

    const sum = (arr, k) => money(arr.reduce((t, r) => t + num(r[k]), 0));
    const orders = days.reduce((t, d) => t + d.orders, 0);
    const sales = sum(days, "sales");
    const collected = sum(days, "collected");
    const expenses = sum(days, "expenses");
    const grnCost = sum(days, "grnCost");
    const grnCount = days.reduce((t, d) => t + d.grns, 0);

    const pettyDeposits = money(
      pettyRows
        .filter((r) => r.status_id === PETTY_CASH_DEPOSIT)
        .reduce((t, r) => t + num(r.amount), 0),
    );
    const pettyWithdrawals = money(
      pettyRows
        .filter((r) => r.status_id === PETTY_CASH_WITHDRAW)
        .reduce((t, r) => t + num(r.amount), 0),
    );
    const walletWithdrawals = sum(walletRows, "amount");

    // ----- year table -----
    const yMap = {};
    const ym = (m) =>
      (yMap[m] = yMap[m] || {
        month: Number(m),
        orders: 0,
        sales: 0,
        collected: 0,
        expenses: 0,
        grns: 0,
        grnCost: 0,
      });
    ySales.forEach((r) => {
      const x = ym(r.m);
      x.orders = r.orders;
      x.sales = num(r.sales);
    });
    yCollected.forEach((r) => {
      ym(r.m).collected = num(r.collected);
    });
    yExpenses.forEach((r) => {
      ym(r.m).expenses = num(r.expenses);
    });
    yGrn.forEach((r) => {
      const x = ym(r.m);
      x.grns = r.grns;
      x.grnCost = num(r.cost);
    });
    const months = Object.values(yMap)
      .sort((a, b) => a.month - b.month)
      .map((m) => ({
        ...m,
        sales: money(m.sales),
        collected: money(m.collected),
        expenses: money(m.expenses),
        grnCost: money(m.grnCost),
      }));

    res.json({
      success: true,
      data: {
        branches: branches.map((b) => ({ id: b.id, name: b.name })),
        selectedLocationId: loc,
        summary: {
          orders,
          sales,
          collected,
          expenses,
          grnCount,
          grnCost,
          salesMinusExpenses: money(sales - expenses),
          walletNet: money(collected - expenses),
          netCash: money(collected - expenses - grnCost),
          unpaidOnMonthBills: unpaid.outstanding,
          pettyDeposits,
          pettyWithdrawals,
          walletWithdrawals,
          pettyBalance: balances.pettyBalance,
          walletBalance: balances.walletBalance,
        },
        days,
        byMethod: byMethod.map((m) => ({
          method: m.method,
          total: num(m.total),
          payments: m.payments,
        })),
        expenses: expenseItems.map((e) => ({
          date: e.d,
          description: e.description || "",
          amount: money(e.amount),
        })),
        pettyCash: pettyRows.map((r) => ({
          date: r.d,
          time: r.t,
          type: r.status_id === PETTY_CASH_WITHDRAW ? "Withdraw" : "Deposit",
          amount: money(r.amount),
          by: r.who || "-",
        })),
        walletWithdrawalList: walletRows.map((r) => ({
          date: r.d,
          time: r.t,
          amount: money(r.amount),
          by: r.who || "-",
        })),
        year: { year: Number(year), months },
      },
    });
  } catch (error) {
    console.error("Error in getSimpleMonth:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};

exports.getSimpleDay = async (req, res) => {
  const db = getDbConnection(req, res);
  if (!db)
    return res
      .status(401)
      .json({ success: false, error: "Session expired. Please login again." });
  try {
    const date = req.query.date;
    if (!isIsoDate(date))
      return res
        .status(400)
        .json({ success: false, error: "Date must look like YYYY-MM-DD." });
    const l = resolveLocation(req);
    if (l.error)
      return res.status(400).json({ success: false, error: l.error });
    const loc = l.loc;

    const iL = byLoc("i.invoice_location", loc);
    const aL = byLoc("aph.location_id", loc);
    const dL = byLoc("dr.location_id", loc);
    const hL = byLoc("h.location_id", loc);

    const [
      branches,
      payments,
      sales,
      expenseItems,
      pettyRows,
      walletRows,
      balances,
    ] = await Promise.all([
      fetchBranches(db),
      q(
        db,
        `SELECT aph.idadvance_payment_history AS id, aph.invoice_invoice_id AS invoice_id,
                    TIME_FORMAT(aph.time, '%H:%i') AS t, COALESCE(aph.paid_amount, 0) AS amount,
                    aph.payment_method AS method_id,
                    COALESCE(pm.payment_name, CONCAT('Method #', aph.payment_method)) AS method,
                    c.name AS customer
               FROM advance_payment_history aph
               LEFT JOIN payment_method pm ON pm.Payment_id = aph.payment_method
               LEFT JOIN invoice i ON i.invoice_id = aph.invoice_invoice_id
               LEFT JOIN customer c ON c.mobile = i.customer_mobile
              WHERE aph.date = ?${aL.sql} ORDER BY aph.time, aph.idadvance_payment_history`,
        [date, ...aL.params],
      ),
      q(
        db,
        `SELECT COUNT(*) AS orders, COALESCE(ROUND(SUM(${NET}), 2), 0) AS sales
               FROM invoice i WHERE DATE(i.date) = ?${iL.sql}`,
        [date, ...iL.params],
      ),
      q(
        db,
        `SELECT ri.description, COALESCE(ri.amount, 0) AS amount
               FROM report_item ri JOIN daily_report dr ON dr.report_id = ri.daily_report_report_id
              WHERE dr.date = ?${dL.sql} ORDER BY ri.report_item_id`,
        [date, ...dL.params],
      ),
      q(
        db,
        `SELECT TIME_FORMAT(h.time, '%H:%i') AS t, h.petty_cash_status_petty_cash_status_id AS status_id,
                    COALESCE(h.amount, 0) AS amount,
                    COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.fname, u.lname)), ''), u.username) AS who
               FROM petty_cash_history h LEFT JOIN users u ON u.id = h.users_id
              WHERE h.date = ?${hL.sql} ORDER BY h.time`,
        [date, ...hL.params],
      ),
      q(
        db,
        `SELECT TIME_FORMAT(h.time, '%H:%i') AS t, COALESCE(h.amount, 0) AS amount,
                    COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.fname, u.lname)), ''), u.username) AS who
               FROM wallet_history h LEFT JOIN users u ON u.id = h.users_id
              WHERE h.date = ?${hL.sql} ORDER BY h.time`,
        [date, ...hL.params],
      ),
      fetchBalances(db, loc),
    ]);

    // one row per invoice, with how it was paid
    const inv = new Map();
    const methodTotals = {};
    let collected = 0;
    let cash = 0;
    payments.forEach((p) => {
      const a = num(p.amount);
      collected += a;
      if (p.method_id === CASH_METHOD_ID) cash += a;
      methodTotals[p.method] = (methodTotals[p.method] || 0) + a;
      if (!inv.has(p.invoice_id))
        inv.set(p.invoice_id, {
          invoice_id: p.invoice_id,
          customer: p.customer || "-",
          total: 0,
          parts: [],
        });
      const g = inv.get(p.invoice_id);
      g.total += a;
      g.parts.push({ method: p.method, amount: money(a) });
    });
    const expenseTotal = money(
      expenseItems.reduce((t, e) => t + num(e.amount), 0),
    );
    const pettyDeposits = money(
      pettyRows
        .filter((r) => r.status_id === PETTY_CASH_DEPOSIT)
        .reduce((t, r) => t + num(r.amount), 0),
    );
    const pettyWithdrawals = money(
      pettyRows
        .filter((r) => r.status_id === PETTY_CASH_WITHDRAW)
        .reduce((t, r) => t + num(r.amount), 0),
    );

    res.json({
      success: true,
      data: {
        date,
        branches: branches.map((b) => ({ id: b.id, name: b.name })),
        selectedLocationId: loc,
        summary: {
          collected: money(collected),
          cash: money(cash),
          expenses: expenseTotal,
          orders: sales[0].orders,
          sales: num(sales[0].sales),
          walletNet: money(collected - expenseTotal),
          cashToBank: money(cash - expenseTotal), // cash received minus cash spent
          pettyDeposits,
          pettyWithdrawals,
          walletWithdrawals: money(
            walletRows.reduce((t, r) => t + num(r.amount), 0),
          ),
          pettyBalance: balances.pettyBalance,
          walletBalance: balances.walletBalance,
        },
        invoices: Array.from(inv.values()).map((g) => ({
          ...g,
          total: money(g.total),
        })),
        byMethod: Object.keys(methodTotals)
          .map((k) => ({ method: k, total: money(methodTotals[k]) }))
          .sort((a, b) => b.total - a.total),
        expenses: expenseItems.map((e) => ({
          description: e.description || "",
          amount: money(e.amount),
        })),
        pettyCash: pettyRows.map((r) => ({
          time: r.t,
          type: r.status_id === PETTY_CASH_WITHDRAW ? "Withdraw" : "Deposit",
          amount: money(r.amount),
          by: r.who || "-",
        })),
        walletWithdrawalList: walletRows.map((r) => ({
          time: r.t,
          amount: money(r.amount),
          by: r.who || "-",
        })),
      },
    });
  } catch (error) {
    console.error("Error in getSimpleDay:", error);
    res.status(500).json({
      success: false,
      error: error.message || "Internal server error",
    });
  } finally {
    if (db) db.end();
  }
};
