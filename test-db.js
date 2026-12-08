const mysql = require("mysql2");
const t = Date.now();
const c = mysql.createConnection({
  host: "31.97.61.250",
  port: 3306,
  user: "sanka",
  password: "Sanka123!@",
  database: "optielite",
  connectTimeout: 20000,
});
c.connect((err) => {
  console.log("took", Date.now() - t, "ms");
  if (err) return console.error("FAILED:", err.code, err.message);
  c.query("SELECT 1 AS ok", (e, r) => {
    console.log(e ? e : r);
    c.end();
  });
});