const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const pool = require("../../database/connection");

async function registerPushDevice(req, res) {
  const { token, platform } = req.body || {};
  if (typeof token !== "string" || token.trim().length < 20 || token.length > 4096) {
    return res.status(400).json({ success: false, message: "A valid device token is required" });
  }
  if (platform != null && !["ios", "android"].includes(platform)) {
    return res.status(400).json({ success: false, message: "Platform must be ios or android" });
  }
  try {
    await pool.query(
      `INSERT INTO push_devices (user_id,token,platform) VALUES ($1,$2,$3)
       ON CONFLICT (token) DO UPDATE SET user_id=EXCLUDED.user_id,platform=EXCLUDED.platform,updated_at=CURRENT_TIMESTAMP`,
      [req.user.userId, token.trim(), platform || null],
    );
    return res.json({ success: true, message: "Push device registered" });
  } catch (error) {
    console.error("Register push device error:", error);
    return res.status(500).json({ success: false, message: "Could not register push device" });
  }
}

async function unregisterPushDevice(req, res) {
  const { token } = req.body || {};
  if (typeof token !== "string" || !token.trim()) {
    return res.status(400).json({ success: false, message: "Device token is required" });
  }
  try {
    await pool.query("DELETE FROM push_devices WHERE user_id=$1 AND token=$2", [req.user.userId, token.trim()]);
    return res.json({ success: true, message: "Push device removed" });
  } catch (error) {
    console.error("Unregister push device error:", error);
    return res.status(500).json({ success: false, message: "Could not remove push device" });
  }
}

async function login(req, res) {
  try {
    const { email, password } = req.body;

    if (typeof email !== "string" || typeof password !== "string" || !email.trim() || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required",
      });
    }

    if (email.length > 254 || password.length > 128) {
      return res.status(400).json({ success: false, message: "Email or password is too long" });
    }

    const result = await pool.query(
      `
      SELECT
        u.id,
        u.institute_id,
        i.name AS institute_name,
        u.name,
        u.email,
        u.password_hash,
        u.role,
        u.status
      FROM users u
      LEFT JOIN institutes i ON i.id = u.institute_id
      WHERE u.email = $1
      `,
      [email.trim()],
    );

    if (result.rows.length === 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const user = result.rows[0];

    if (user.status !== "ACTIVE") {
      return res.status(403).json({
        success: false,
        message: "User account is not active",
      });
    }

    const passwordValid = await bcrypt.compare(password, user.password_hash);

    if (!passwordValid) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password",
      });
    }

    const token = jwt.sign(
      {
        userId: user.id,
        role: user.role,
        instituteId: user.institute_id,
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "7d",
      },
    );

    return res.json({
      success: true,
      message: "Login successful",

      data: {
        token,

        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          instituteId: user.institute_id,
          instituteName: user.institute_name || null,
        },
      },
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Login failed",
    });
  }
}

module.exports = {
  login,
  registerPushDevice,
  unregisterPushDevice,
};
