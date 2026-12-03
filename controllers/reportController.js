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

    const [year, month] = yearMonth.split("-");
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${month}-${lastDay}`;

    // 1) Total Sales (subtotal is the real invoice total; total_price is unused/0 in this schema)
    // NOTE: subtotal is stored as VARCHAR. If it ever contains a thousands-separator
    // comma (e.g. "76,600.00" instead of "76600.00"), MySQL's CAST(... AS DECIMAL)
    // silently truncates at the comma (76,600.00 -> 76) instead of erroring, which
    // undercounts totals. REPLACE strips any commas before the cast so this can't happen.
    const salesResult = await new Promise((resolve, reject) => {
      db.query(
        `SELECT COALESCE(SUM(CAST(REPLACE(subtotal, ',', '') AS DECIMAL(10,2))), 0) as totalSales 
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
        `SELECT COALESCE(SUM(paid_amount), 0) as totalCollected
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

    res.json({
      success: true,
      totalSales,
      totalOrdersCount,
      totalCashCollected,
      differenceVsSales: totalCashCollected - totalSales,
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

    const [year, month] = yearMonth.split("-");
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${month}-${lastDay}`;

    const results = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
                    pm.payment_name AS payment_method_name,
                    COALESCE(SUM(aph.paid_amount), 0) AS total_amount,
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
 *
 * The payment-method columns are driven off the `payment_method` table itself
 * (not hardcoded IDs), so any method that exists there - Cash, Card, Bank Deposit,
 * Online Bank Transfer, MintPay, KOKO, or anything added later - automatically
 * shows up as its own column with zero special-casing.
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getDailyTrend = async (req, res) => {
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

    const [year, month] = yearMonth.split("-");
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${month}-${lastDay}`;

    // 0) Every payment method currently defined - this drives the column list,
    // so nothing is ever silently left out.
    const paymentMethods = await new Promise((resolve, reject) => {
      db.query(
        `SELECT Payment_id, payment_name FROM payment_method ORDER BY Payment_id`,
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    // 1) Daily sales from invoice table
    // subtotal is VARCHAR - strip any thousands-separator commas before casting,
    // otherwise CAST(... AS DECIMAL) silently truncates at the comma (see note above).
    const dailySales = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
                    DATE(date) as transaction_date,
                    COALESCE(SUM(CAST(REPLACE(subtotal, ',', '') AS DECIMAL(10,2))), 0) as sales_amount,
                    COUNT(*) as invoice_count
                FROM invoice
                WHERE DATE(date) BETWEEN ? AND ?
                GROUP BY DATE(date)
                ORDER BY transaction_date`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    // 2) Daily collection totals (native DATE column, own date/location independent of invoice)
    const dailyCollection = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
        aph.date as transaction_date,
        COALESCE(SUM(aph.paid_amount), 0) as total_amount,
        COUNT(*) as payment_count
    FROM advance_payment_history aph
    WHERE aph.date BETWEEN ? AND ?
    GROUP BY aph.date
    ORDER BY aph.date`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    // 3) Daily collection split by EVERY payment method (not hardcoded to a fixed set of IDs)
    const dailyCollectionByMethod = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
        aph.date as transaction_date,
        aph.payment_method as payment_method_id,
        COALESCE(SUM(aph.paid_amount), 0) as amount
    FROM advance_payment_history aph
    WHERE aph.date BETWEEN ? AND ?
    GROUP BY aph.date, aph.payment_method
    ORDER BY aph.date`,
        [startDate, endDate],
        (err, results) => {
          if (err) reject(err);
          else resolve(results);
        },
      );
    });

    // ---- Merge everything into one row per date ----
    const dateMap = new Map();

    const emptyPaymentBreakdown = () => {
      const obj = {};
      paymentMethods.forEach((pm) => {
        obj[pm.payment_name] = 0;
      });
      return obj;
    };

    // Format using LOCAL date parts. toISOString() converts to UTC first, which
    // shifts the date back by one day when the server runs ahead of UTC (e.g. Sri Lanka, UTC+5:30).
    const toDateStr = (d) => {
      if (!(d instanceof Date)) return d;
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      return `${y}-${m}-${day}`;
    };

    const ensureRow = (dateStr) => {
      if (!dateMap.has(dateStr)) {
        dateMap.set(dateStr, {
          transaction_date: dateStr,
          sales_amount: 0,
          invoice_count: 0,
          collected_amount: 0,
          payment_count: 0,
          payment_breakdown: emptyPaymentBreakdown(),
        });
      }
      return dateMap.get(dateStr);
    };

    dailySales.forEach((sale) => {
      const dateStr = toDateStr(sale.transaction_date);
      const row = ensureRow(dateStr);
      row.sales_amount = parseFloat(sale.sales_amount) || 0;
      row.invoice_count = sale.invoice_count;
    });

    dailyCollection.forEach((collection) => {
      const dateStr = toDateStr(collection.transaction_date);
      const row = ensureRow(dateStr);
      row.collected_amount = parseFloat(collection.total_amount) || 0;
      row.payment_count = collection.payment_count;
    });

    dailyCollectionByMethod.forEach((r) => {
      const dateStr = toDateStr(r.transaction_date);
      const row = ensureRow(dateStr);
      const method = paymentMethods.find(
        (pm) => pm.Payment_id === r.payment_method_id,
      );
      const methodName = method
        ? method.payment_name
        : `Method #${r.payment_method_id}`;
      row.payment_breakdown[methodName] =
        (row.payment_breakdown[methodName] || 0) + (parseFloat(r.amount) || 0);
    });

    const result = Array.from(dateMap.values()).sort(
      (a, b) => new Date(a.transaction_date) - new Date(b.transaction_date),
    );

    res.json({
      success: true,
      // full ordered list of payment method names - the frontend uses this
      // to build one column per method, in this order
      paymentMethods: paymentMethods.map((pm) => pm.payment_name),
      data: result,
    });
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
 * Get branch-wise breakdown for monthly report
 *
 * IMPORTANT: sales and collections are computed in independent subqueries and joined
 * on location id — NOT by chaining advance_payment_history through invoice. That old
 * approach dropped payments made in a different month than the invoice, and mis-attributed
 * payments collected at a different branch than the invoice's branch, since
 * advance_payment_history has its own location_id and date independent of the invoice.
 *
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
exports.getBranchBreakdown = async (req, res) => {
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

    const [year, month] = yearMonth.split("-");
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${month}-${lastDay}`;

    const results = await new Promise((resolve, reject) => {
      db.query(
        `SELECT
                    l.id as location_id,
                    l.location_name,
                    l.branch_name,
                    COALESCE(s.total_orders, 0) as total_orders,
                    COALESCE(s.total_sales, 0) as total_sales,
                    COALESCE(c.total_collection, 0) as total_collection,
                    COALESCE(s.unique_customers, 0) as unique_customers
                FROM location l
                LEFT JOIN (
                    SELECT
                        i.invoice_location,
                        COUNT(DISTINCT i.invoice_id) as total_orders,
                        SUM(CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2))) as total_sales,
                        COUNT(DISTINCT i.customer_mobile) as unique_customers
                    FROM invoice i
                    WHERE DATE(i.date) BETWEEN ? AND ?
                    GROUP BY i.invoice_location
                ) s ON s.invoice_location = l.id
                LEFT JOIN (
                    SELECT
                        aph.location_id,
                        SUM(aph.paid_amount) as total_collection
                    FROM advance_payment_history aph
                    WHERE aph.date BETWEEN ? AND ?
                    GROUP BY aph.location_id
                ) c ON c.location_id = l.id
                ORDER BY total_sales DESC`,
        [startDate, endDate, startDate, endDate],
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

    const [year, month] = yearMonth.split("-");
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${month}-${lastDay}`;

    // Execute all queries in parallel
    const [
      salesResult,
      ordersResult,
      collectionResult,
      paymentBreakdown,
      branchBreakdown,
      dailyTrend,
      pendingInvoices,
    ] = await Promise.all([
      // Total Sales
      new Promise((resolve, reject) => {
        db.query(
          `SELECT COALESCE(SUM(CAST(REPLACE(subtotal, ',', '') AS DECIMAL(10,2))), 0) as totalSales 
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
          `SELECT COALESCE(SUM(paid_amount), 0) as totalCollected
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
                        COALESCE(SUM(aph.paid_amount), 0) AS total_amount,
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

      // Branch Breakdown (sales and collection computed independently, joined on location id —
      // see note in getBranchBreakdown above for why this replaced the old invoice-chained join)
      new Promise((resolve, reject) => {
        db.query(
          `SELECT
                        l.location_name,
                        l.branch_name,
                        COALESCE(s.total_orders, 0) as total_orders,
                        COALESCE(s.total_sales, 0) as total_sales,
                        COALESCE(c.total_collection, 0) as total_collection
                    FROM location l
                    LEFT JOIN (
                        SELECT
                            i.invoice_location,
                            COUNT(DISTINCT i.invoice_id) as total_orders,
                            SUM(CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2))) as total_sales
                        FROM invoice i
                        WHERE DATE(i.date) BETWEEN ? AND ?
                        GROUP BY i.invoice_location
                    ) s ON s.invoice_location = l.id
                    LEFT JOIN (
                        SELECT
                            aph.location_id,
                            SUM(aph.paid_amount) as total_collection
                        FROM advance_payment_history aph
                        WHERE aph.date BETWEEN ? AND ?
                        GROUP BY aph.location_id
                    ) c ON c.location_id = l.id
                    ORDER BY total_sales DESC`,
          [startDate, endDate, startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // Daily Trend
      new Promise((resolve, reject) => {
        db.query(
          `SELECT 
                        DATE(i.date) as transaction_date,
                        COALESCE(SUM(CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2))), 0) as sales_amount,
                        COUNT(DISTINCT i.invoice_id) as invoice_count,
                        (
                            SELECT COALESCE(SUM(paid_amount), 0)
                            FROM advance_payment_history aph2
                            WHERE aph2.date = DATE(i.date)
                        ) as collected_amount
                    FROM invoice i
                    WHERE DATE(i.date) BETWEEN ? AND ?
                    GROUP BY DATE(i.date)
                    ORDER BY transaction_date`,
          [startDate, endDate],
          (err, results) => {
            if (err) reject(err);
            else resolve(results);
          },
        );
      }),

      // Pending Invoices
      new Promise((resolve, reject) => {
        db.query(
          `SELECT 
                        i.invoice_id,
                        CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2)) as total_price,
                        COALESCE(SUM(aph.paid_amount), 0) as paid_amount,
                        (CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2)) - COALESCE(SUM(aph.paid_amount), 0)) as pending_amount,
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
          pendingAmount: totalSales - totalCashCollected,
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

    const [year, month] = yearMonth.split("-");
    const startDate = `${year}-${month}-01`;
    const lastDay = new Date(year, month, 0).getDate();
    const endDate = `${year}-${month}-${lastDay}`;

    const invoices = await new Promise((resolve, reject) => {
      db.query(
        `SELECT 
                    i.invoice_id,
                    i.date as invoice_date,
                    c.name as customer_name,
                    c.mobile,
                    CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2)) as total_price,
                    COALESCE(SUM(aph.paid_amount), 0) as paid_amount,
                    (CAST(REPLACE(i.subtotal, ',', '') AS DECIMAL(10,2)) - COALESCE(SUM(aph.paid_amount), 0)) as pending_amount,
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
      const csvRows = [headers];

      invoices.forEach((inv) => {
        csvRows.push([
          inv.invoice_id,
          inv.invoice_date,
          `"${(inv.customer_name || "N/A").replace(/"/g, '""')}"`,
          inv.mobile || "N/A",
          inv.total_price,
          inv.paid_amount,
          inv.pending_amount,
          inv.payment_status || "Unknown",
          `"${(inv.branch_name || inv.location_name || "N/A").replace(/"/g, '""')}"`,
        ]);
      });

      const csvContent = csvRows.map((row) => row.join(",")).join("\n");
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
              COALESCE(SUM(aph.paid_amount), 0) AS earned,
              COUNT(*) AS payment_count
       FROM advance_payment_history aph
       WHERE aph.date BETWEEN ? AND ?
       GROUP BY aph.date
       ORDER BY aph.date`,
      [startDate, endDate],
    ),
    runQuery(
      db,
      `SELECT aph.location_id, COALESCE(SUM(aph.paid_amount), 0) AS earned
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
      return res
        .status(400)
        .json({
          success: false,
          error: "yearMonth parameter is required (format: YYYY-MM)",
        });
    }
    const data = await buildExpensesData(db, range.startDate, range.endDate);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getExpensesReport:", error);
    res
      .status(500)
      .json({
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
      return res
        .status(400)
        .json({
          success: false,
          error: "yearMonth parameter is required (format: YYYY-MM)",
        });
    }
    const data = await buildPettyCashData(db, range.startDate, range.endDate);
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getPettyCashReport:", error);
    res
      .status(500)
      .json({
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
      return res
        .status(400)
        .json({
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
    res
      .status(500)
      .json({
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
      return res
        .status(400)
        .json({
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
    res
      .status(500)
      .json({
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
