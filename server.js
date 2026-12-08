const express = require("express");
const cors = require("cors");
const session = require("express-session");
const path = require("path"); // Added for cleaner path handling

const app = express();
const port = 3000;

const userRoutes = require("./routes/userRoutes");
const branchRoutes = require("./routes/branchRoutes");
const billRoutes = require("./routes/billRoutes");
const customerRoutes = require("./routes/customerRoutes");
const stockRoutes = require("./routes/stockRoutes");
const prescriptionRoutes = require("./routes/prescriptionRoutes");
const reportRoutes = require("./routes/reportRoutes");
const activityRoutes = require("./routes/activityRoutes");
const { ActivityPage } = require("./controllers/activityController");
const editOrderRoutes = require("./routes/editOrderRoutes");
const stockManageRoutes = require("./routes/stockManageRoutes");
const orderDeleteRoutes = require("./routes/orderDeleteRoutes");
const smsRoutes = require("./routes/smsRoutes");

// --- Middleware ---
app.use(cors());
app.use(express.json());
app.use(
  session({
    secret: process.env.SESSION_SECRET || "change-this-secret",
    cookie: { maxAge: 3600000 }, // 1 hour
    resave: false,
    saveUninitialized: false,
  }),
);

/**
 * Serve the "public" folder as the root for static files.
 */
app.use(express.static(path.join(__dirname, "public"), { index: false }));

// --- Controller Routes ---
app.use("/api/users", userRoutes);
app.use("/user", userRoutes);
app.use("/branch", branchRoutes);
app.use("/api/bill", billRoutes);
app.use("/api/customer", customerRoutes);
app.use("/api/stock", stockRoutes);
app.use("/api/prescription", prescriptionRoutes);
app.use("/api", reportRoutes);
app.use("/api/activity", activityRoutes); //API
app.get("/activities", ActivityPage); // page
app.use("/api/edit-order", editOrderRoutes);
app.use("/api/stock-manage", stockManageRoutes);
app.use("/api/orders", orderDeleteRoutes);
app.use("/api/sms", smsRoutes);

// --- Page Routes ---
app.get("/", (req, res) => {
  console.log("Session in / route:", req.session);
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public", "index.html"));
  } else {
    res.redirect("/login");
  }
});

app.get("/login", (req, res) => {
  // If already logged in, redirect to home
  if (req.session && req.session.username) {
    res.redirect("/");
  } else {
    res.sendFile(path.join(__dirname, "public", "auth-login.html"));
  }
});

app.get("/manage_bills", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public", "bills", "manageBills.html"));
  } else {
    res.redirect("/login");
  }
});

app.get("/add_bill", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public", "bills", "addBill.html"));
  } else {
    res.redirect("/login");
  }
});

app.get("/customerRegister", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(
      path.join(__dirname, "public", "customer", "customerRegister.html"),
    );
  } else {
    res.redirect("/login");
  }
});

app.get("/add_prescription", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(
      path.join(__dirname, "public", "prescription", "add-prescription.html"),
    );
  } else {
    res.redirect("/login");
  }
});

app.get("/view_prescriptions", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(
      path.join(__dirname, "public", "prescription", "prescription.html"),
    );
  } else {
    res.redirect("/login");
  }
});

app.get("/goReports", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public", "reports", "reports.html"));
  } else {
    res.redirect("/login");
  }
});

// Edit Order page (session protected, same pattern as the other pages)
app.get("/edit_order/:id", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public/bills/editOrder.html"));
  } else {
    res.redirect("/login");
  }
});

// Stock Management page (session protected, same pattern as the other pages)
app.get("/stock_management", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public/stock/stockManagement.html"));
  } else {
    res.redirect("/login");
  }
});
// Broadcast SMS page (session protected, same pattern as the other pages)
app.get("/broadcast_sms", (req, res) => {
  if (req.session && req.session.username) {
    res.sendFile(path.join(__dirname, "public/sms/broadcast.html"));
  } else {
    res.redirect("/login");
  }
});

process.on("uncaughtException", (err) =>
  console.error("[uncaughtException]", err && err.stack),
);
process.on("unhandledRejection", (reason) =>
  console.error("[unhandledRejection]", reason),
);
app.use((err, req, res, next) => {
  console.error("[express error]", err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(port, () => {
  console.log(`Server running on http://localhost:3000`);
});
