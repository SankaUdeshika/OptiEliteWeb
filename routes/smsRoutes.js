const express = require("express");
const router = express.Router();
const c = require("../controllers/smsController");

router.get("/status", c.getStatus);
router.get("/audience", c.getAudience);
router.get("/templates", c.listTemplates);
router.put("/templates/:id", c.updateTemplate);
router.post("/send", c.sendBroadcast);
router.post("/invoice-thankyou/:invoiceId", c.invoiceThankYou);

module.exports = router;