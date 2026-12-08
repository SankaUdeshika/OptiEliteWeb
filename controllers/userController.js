const path = require("path");
const getAppDb = require("../db/appDb");
const getUserDb = require("../db/userDb");

const getAllUsers = (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
};

const login = (req, res) => {
  const { username, password } = req.body || {};
  const statusID = 1;
  if (!username || !password) return res.send("Invalid");

  const fail = (msg, err) => {
    console.error(msg, err && (err.code || err.message));
    if (!res.headersSent) res.status(500).json({ error: "DB Error" });
  };

  let UserDb;
  try { UserDb = getUserDb(); } catch (e) { return fail("Login: cannot open user DB:", e); }

  UserDb.query(
    "SELECT * FROM `users` WHERE `user-name` = ? AND `password` = ? AND `user_status_status_id` = ?",
    [username, password, statusID],
    (err, result) => {
      if (err) return fail("Error fetching users:", err);
      if (!result || result.length === 0) return res.send("Invalid");
      const user = result[0];

      let db;
      try { db = getAppDb(user.db_name); } catch (e) { return fail("Login: cannot open app DB:", e); }

      db.query(
        "SELECT * FROM `users` INNER JOIN `location` ON `location`.`id` = `users`.`location_id` WHERE `username` = ? AND `password` = ?",
        [username, password],
        (err2, userResults) => {
          if (err2) return fail("Error fetching user details:", err2);
          if (!userResults || userResults.length === 0) return res.send("Invalid");

          req.session.user = {
            id: userResults[0].id,
            username: user["user-name"],
            db_name: user["db_name"],
            fname: userResults[0].fname,
            lname: userResults[0].lname,
            email: userResults[0].email,
            password: userResults[0].password, // branchController still needs it
            location_id: userResults[0].location_id,
            location_name: userResults[0].location_name,
          };
          req.session.username = username;
          req.session.db_name = user.db_name;

          db.query("SELECT * FROM `location`", (err3, branchLocations) => {
            if (err3) return fail("Error fetching branch data:", err3);
            return res.send(branchLocations);
          });
        },
      );
    },
  );
};

const updateUserLocation = (req, res) => {
  if (!req.session || !req.session.user) return res.status(401).json({ error: "Unauthorized" });
  const db = getAppDb(req.session.user.db_name);
  db.query(
    "UPDATE `users` SET `location_id` = ? WHERE `id` = ?",
    [req.body.location_id, req.session.user.id],
    (err) => {
      if (err) {
        console.error("Error updating user location:", err.code || err.message);
        return res.status(500).json({ error: "DB Error" });
      }
      req.session.user.location_id = req.body.location_id;
      return res.json({ success: true, message: "Location updated successfully" });
    },
  );
};

const getUserDetails = (req, res) => {
  const u = req.session.user;
  if (!u) return res.status(401).json({ error: "Unauthorized" });
  return res.json({
    id: u.id, username: u.username, fname: u.fname, lname: u.lname,
    email: u.email, location_id: u.location_id, location_name: u.location_name,
  });
};

module.exports = { login, getAllUsers, updateUserLocation, getUserDetails };