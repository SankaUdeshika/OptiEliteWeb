// db/userDb.js

const { getPool, wrap } = require("./pool");
const USER_DB_CONFIG = {
  host: "31.97.61.250",
  port: Number(3306),
  user: "sanka",
  password: "Sanka123!@",
  database: "optielite_users",
};
module.exports = function getUserDb() {
  return wrap(getPool(USER_DB_CONFIG));
};

