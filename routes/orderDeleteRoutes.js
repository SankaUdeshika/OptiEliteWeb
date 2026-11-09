const express = require("express");
const router = express.Router();
const { canDelete, deleteOrder } = require("../controllers/orderDeleteController");

router.get("/can-delete", canDelete);   // before "/:id" so it is not read as an invoice id
router.delete("/:id", deleteOrder);

module.exports = router;