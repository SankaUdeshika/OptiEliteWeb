const express = require("express");
const router = express.Router();
const c = require("../controllers/stockManageController");

router.get("/lookups", c.getLookups);

// product stock
router.get("/stock", c.listStock);
router.post("/stock", c.addStock);
router.put("/stock/:id", c.updateStock);
router.delete("/stock/:id", c.deleteStock);

// products
router.get("/products", c.listProducts);
router.post("/products", c.addProduct);
router.put("/products/:id", c.updateProduct);

// lens stock
router.get("/lens", c.listLens);
router.post("/lens", c.addLens);
router.put("/lens/:id", c.updateLens);
router.delete("/lens/:id", c.deleteLens);

// brands & suppliers
router.post("/brands", c.addBrand);
router.put("/brands/:id", c.updateBrand);
router.delete("/brands/:id", c.deleteBrand);
router.post("/suppliers", c.addSupplier);
router.delete("/suppliers/:id", c.deleteSupplier);

module.exports = router;