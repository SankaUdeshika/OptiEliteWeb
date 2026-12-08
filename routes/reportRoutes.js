const express = require("express");
const router = express.Router();
const reportController = require("../controllers/reportController");

// Monthly report routes
router.get("/monthly-report/summary", reportController.getMonthlySummary);
router.get(
  "/monthly-report/payment-breakdown",
  reportController.getPaymentBreakdown,
);
router.get("/monthly-report/daily-trend", reportController.getDailyTrend);
router.get(
  "/monthly-report/branch-breakdown",
  reportController.getBranchBreakdown,
);
router.get(
  "/monthly-report/complete",
  reportController.getCompleteMonthlyReport,
);
router.get("/monthly-report/export", reportController.exportMonthlyReport);

router.get("/monthly-report/cash-sections", reportController.getCashSections);
router.get("/monthly-report/expenses", reportController.getExpensesReport);
router.get("/monthly-report/wallet", reportController.getWalletReport);
router.get("/monthly-report/petty-cash", reportController.getPettyCashReport);
router.get(
  "/monthly-report/collected-payments",
  reportController.getCollectedPayments,
);

router.get("/monthly-report/simple-month", reportController.getSimpleMonth);
router.get("/monthly-report/simple-day", reportController.getSimpleDay);

module.exports = router;
