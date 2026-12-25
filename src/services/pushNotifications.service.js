let firebaseMessaging;

function getMessaging() {
  if (firebaseMessaging) return firebaseMessaging;
  if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON && !process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    return null;
  }

  const admin = require("firebase-admin");
  if (!admin.apps.length) {
    const options = {};
    if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
      options.credential = admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON));
    } else {
      options.credential = admin.credential.applicationDefault();
    }
    admin.initializeApp(options);
  }
  firebaseMessaging = admin.messaging();
  return firebaseMessaging;
}

async function sendTestAssigned(pool, { instituteId, testId, title, batchId, studentId }) {
  const messaging = getMessaging();
  if (!messaging) {
    console.warn("Firebase push notifications are disabled: configure Firebase Admin credentials");
    return;
  }

  const result = await pool.query(
    `SELECT DISTINCT d.token
       FROM push_devices d
       JOIN users u ON u.id=d.user_id AND u.status='ACTIVE' AND u.role='STUDENT'
       JOIN students s ON s.user_id=u.id AND s.institute_id=$1
      WHERE ($2::uuid IS NOT NULL AND EXISTS (
        SELECT 1 FROM enrollments e WHERE e.student_id=s.id AND e.batch_id=$2 AND e.status='ACTIVE'
      )) OR ($3::uuid IS NOT NULL AND s.id=$3)`,
    [instituteId, batchId || null, studentId || null],
  );
  const tokens = result.rows.map((row) => row.token);
  if (!tokens.length) return;

  for (let i = 0; i < tokens.length; i += 500) {
    const chunk = tokens.slice(i, i + 500);
    const response = await messaging.sendEachForMulticast({
      tokens: chunk,
      notification: {
        title: "New test assigned",
        body: `A new test, ${title}, has been assigned to you.`,
      },
      data: { type: "TEST_ASSIGNED", testId: String(testId) },
    });
    const invalidTokens = [];
    response.responses.forEach((item, index) => {
      if (!item.success && ["messaging/invalid-registration-token", "messaging/registration-token-not-registered"].includes(item.error?.code)) {
        invalidTokens.push(chunk[index]);
      }
    });
    if (invalidTokens.length) {
      await pool.query("DELETE FROM push_devices WHERE token=ANY($1::text[])", [invalidTokens]);
    }
  }
}

module.exports = { sendTestAssigned };
