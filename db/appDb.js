// db/appDb.js
const { getPool, wrap } = require("./pool");
const DB_CONFIG = {
  host: "31.97.61.250",
  port: Number(3306),
  user:"sanka",
  password:"Sanka123!@",
};
module.exports = function getAppDb(dbName) {
  if (!dbName)
    throw new Error("getAppDb: database name is missing (session expired?)");
  return wrap(getPool({ ...DB_CONFIG, database: dbName }));
};


