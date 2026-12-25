const express = require("express");

const {
  login,
  registerPushDevice,
  unregisterPushDevice,
} = require("../controllers/auth.controller");
const { auth } = require("../middleware/auth");
const rateLimit = require("../middleware/rateLimit");

const router = express.Router();

router.post("/login", rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: "Too many login attempts. Please try again in 15 minutes.",
}), login);
router.post("/push-devices", auth, registerPushDevice);
router.delete("/push-devices", auth, unregisterPushDevice);

module.exports = router;
