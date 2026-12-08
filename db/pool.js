const mysql = require("mysql2");
const pools = new Map();

function getPool(config) {
  const key = `${config.host}:${config.port}/${config.database}`;
  if (pools.has(key)) return pools.get(key);
  const pool = mysql.createPool({
    ...config,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    connectTimeout: 20000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    decimalNumbers: true, // DECIMAL columns come back as numbers, not strings
  });
  pool.on("error", (err) => console.error(`[MySQL pool ${key}]`, err.code || err.message));
  pools.set(key, pool);
  return pool;
}

function wrap(pool) {
  let tx = null; // pinned connection while a transaction is open
  const target = () => tx || pool;
  const api = {
    query(sql, params, cb) {
      if (typeof params === "function") { cb = params; params = undefined; }
      return target().query(sql, params, cb);
    },
    beginTransaction(cb) {
      if (tx) return cb(new Error("Transaction already open"));
      pool.getConnection((err, conn) => {
        if (err) return cb(err);
        conn.beginTransaction((err2) => {
          if (err2) { conn.release(); return cb(err2); }
          tx = conn; cb(null);
        });
      });
    },
    commit(cb) {
      if (!tx) return cb(null);
      const conn = tx;
      conn.commit((err) => {
        if (err) return conn.rollback(() => { tx = null; conn.release(); cb(err); });
        tx = null; conn.release(); cb(null);
      });
    },
    rollback(cb) {
      if (!tx) return cb && cb(null);
      const conn = tx;
      conn.rollback(() => { tx = null; conn.release(); cb && cb(null); });
    },
    promise() {
      return {
        query: (sql, params) => api.promiseQuery(sql, params),
        end: async () => api.end(),
      };
    },
    promiseQuery(sql, params) { return target().promise().query(sql, params); },
    escape: mysql.escape,
    escapeId: mysql.escapeId,
    end(cb) { // safe to call any number of times
      if (tx) { const conn = tx; tx = null; conn.rollback(() => conn.release()); }
      if (typeof cb === "function") cb(null);
    },
  };
  return api;
}

module.exports = { getPool, wrap };