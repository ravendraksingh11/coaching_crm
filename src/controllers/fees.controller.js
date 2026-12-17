const pool = require("../../database/connection");
const { generateDueMonthlyFees } = require("../services/fees.service");

const PAYMENT_METHODS = new Set(["CASH", "UPI", "BANK_TRANSFER", "ONLINE_PAYMENT", "OTHER"]);
const FEE_FREQUENCIES = new Set(["ONE_TIME", "MONTHLY", "QUARTERLY", "HALF_YEARLY", "CUSTOM"]);
const FEE_TYPES = new Set(["TUITION", "ADMISSION", "CUSTOM"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function getDateRange(query) {
  const startDate = query.startDate;
  const endDate = query.endDate;
  if ((startDate && !isIsoDate(startDate)) || (endDate && !isIsoDate(endDate))) {
    return { error: "Dates must use YYYY-MM-DD format" };
  }
  if (startDate && endDate && startDate > endDate) {
    return { error: "Start date must be on or before end date" };
  }
  return { startDate, endDate };
}

async function nextReceiptNumber(client, instituteId, date) {
  const year = Number(date.slice(0, 4));
  const result = await client.query(
    `INSERT INTO fee_receipt_sequences (institute_id,receipt_year,last_number)
     VALUES ($1,$2,1)
     ON CONFLICT (institute_id,receipt_year)
     DO UPDATE SET last_number=fee_receipt_sequences.last_number+1
     RETURNING last_number`,
    [instituteId, year],
  );
  return `RCP-${year}-${String(result.rows[0].last_number).padStart(6, "0")}`;
}

function feeStatusSql(alias = "f") {
  return `CASE WHEN ${alias}.paid_amount >= ${alias}.amount THEN 'PAID'
    WHEN ${alias}.due_date < CURRENT_DATE THEN 'OVERDUE'
    WHEN ${alias}.paid_amount > 0 THEN 'PARTIAL' ELSE 'PENDING' END`;
}

function addMonths(dateString, months, dayOfMonth = null) {
  const [year, month, currentDay] = dateString.split("-").map(Number);
  const targetMonth = month - 1 + months;
  const targetYear = year + Math.floor(targetMonth / 12);
  const normalizedMonth = ((targetMonth % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, normalizedMonth, Math.min(dayOfMonth || currentDay, lastDay))).toISOString().slice(0, 10);
}

function splitMoney(total, count) {
  const cents = Math.round(total * 100);
  const base = Math.floor(cents / count);
  const remainder = cents - base * count;
  return Array.from({ length: count }, (_, index) => (base + (index < remainder ? 1 : 0)) / 100);
}

async function getPendingFees(req, res) {
  const frequency = req.query.frequency;
  if (frequency && !["ONE_TIME", "MONTHLY"].includes(frequency)) {
    return res.status(400).json({ success: false, message: "Invalid fee frequency" });
  }
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    const params = [req.user.instituteId];
    const frequencyFilter = frequency ? `AND f.fee_frequency=$${params.push(frequency)}` : "";
    const result = await pool.query(
      `SELECT f.id AS fee_id,f.title,f.fee_frequency,f.amount,f.paid_amount,
         (f.amount-f.paid_amount) AS balance,f.due_date,f.status AS stored_status,
         CASE WHEN f.paid_amount>=f.amount THEN 'PAID'
              WHEN f.due_date<CURRENT_DATE THEN 'OVERDUE'
              WHEN f.paid_amount>0 THEN 'PARTIAL' ELSE 'PENDING' END AS status,
         f.billing_period_start,f.billing_period_end,s.id AS student_id,s.admission_number,
         u.name AS student_name,u.phone,b.name AS batch_name
       FROM fees f JOIN students s ON s.id=f.student_id JOIN users u ON u.id=s.user_id
       LEFT JOIN batches b ON b.id=s.fee_batch_id
       WHERE f.institute_id=$1 AND f.paid_amount<f.amount ${frequencyFilter}
       ORDER BY f.due_date ASC NULLS LAST,u.name`,
      params,
    );
    return res.json({ success: true, data: result.rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not fetch pending fees" });
  }
}

async function getStudentFees(req, res) {
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    const result = await pool.query(
      `SELECT f.*,s.admission_number,u.name AS student_name
       FROM fees f JOIN students s ON s.id=f.student_id JOIN users u ON u.id=s.user_id
       WHERE f.institute_id=$1 AND f.student_id=$2 ORDER BY f.due_date DESC NULLS LAST,f.created_at DESC`,
      [req.user.instituteId, req.params.studentId],
    );
    return res.json({ success: true, data: result.rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not fetch student fees" });
  }
}

async function receiveFee(req, res) {
  const {
    amount,
    paymentMethod = "CASH",
    transactionId,
    paymentDate = new Date().toISOString().slice(0, 10),
    remarks,
    idempotencyKey,
  } = req.body;
  if (
    !PAYMENT_METHODS.has(paymentMethod) ||
    !isIsoDate(paymentDate) ||
    (transactionId != null && (typeof transactionId !== "string" || transactionId.length > 255)) ||
    (remarks != null && (typeof remarks !== "string" || remarks.length > 2000)) ||
    (idempotencyKey != null && (typeof idempotencyKey !== "string" || idempotencyKey.length > 100))
  ) {
    return res.status(400).json({ success: false, message: "Invalid payment details" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (idempotencyKey) {
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
        [req.user.instituteId, idempotencyKey],
      );
      const previous = await client.query(
        "SELECT * FROM payments WHERE institute_id=$1 AND idempotency_key=$2",
        [req.user.instituteId, idempotencyKey],
      );
      if (previous.rowCount) {
        const payment = previous.rows[0];
        const requestedAmount = amount == null ? Number(payment.amount) : Number(amount);
        if (payment.fee_id !== req.params.feeId || Number(payment.amount) !== requestedAmount || payment.payment_type !== "PAYMENT") {
          await client.query("ROLLBACK");
          return res.status(409).json({ success: false, message: "This payment request was already used for different details" });
        }
        await client.query("COMMIT");
        return res.json({
          success: true,
          message: "Payment was already recorded",
          data: { payment, receiptNumber: payment.receipt_number },
        });
      }
    }
    const feeResult = await client.query(
      `SELECT f.*,s.user_id FROM fees f JOIN students s ON s.id=f.student_id
       WHERE f.id=$1 AND f.institute_id=$2 FOR UPDATE`,
      [req.params.feeId, req.user.instituteId],
    );
    if (!feeResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Fee record not found" });
    }
    const fee = feeResult.rows[0];
    const balance = Number(fee.amount) - Number(fee.paid_amount);
    const received = amount == null ? balance : Number(amount);
    if (!Number.isFinite(received) || received <= 0 || !Number.isInteger(received * 100) || received > balance) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: `Payment must be greater than zero and no more than ${balance}` });
    }
    const receiptNumber = await nextReceiptNumber(client, req.user.instituteId, paymentDate);
    const inserted = await client.query(
      `INSERT INTO payments (
         institute_id,fee_id,student_id,student_user_id,amount,payment_method,transaction_id,payment_date,
         receipt_number,recorded_by,remarks,idempotency_key,fee_title_snapshot,fee_frequency_snapshot,
         billing_period_start_snapshot,billing_period_end_snapshot,balance_after
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [
        req.user.instituteId, fee.id, fee.student_id, fee.user_id, received, paymentMethod,
        transactionId || null, paymentDate, receiptNumber, req.user.userId, remarks?.trim() || null,
        idempotencyKey || null, fee.title, fee.fee_frequency, fee.billing_period_start, fee.billing_period_end,
        Number((Number(fee.amount) - Number(fee.paid_amount) - received).toFixed(2)),
      ],
    );
    const paidAmount = Number((Number(fee.paid_amount) + received).toFixed(2));
    const updated = await client.query(
      `UPDATE fees SET paid_amount=$1,
         status=CASE WHEN $1>=amount THEN 'PAID'::fee_status
                     WHEN due_date<CURRENT_DATE THEN 'OVERDUE'::fee_status
                     ELSE 'PARTIAL'::fee_status END
       WHERE id=$2 RETURNING *`,
      [paidAmount, fee.id],
    );
    const newStatus = updated.rows[0].status;
    await client.query("COMMIT");
    return res.json({
      success: true,
      message: newStatus === "PAID" ? "Fee received in full" : "Partial payment received",
      data: { ...updated.rows[0], payment: inserted.rows[0], balance: Number(updated.rows[0].amount) - Number(updated.rows[0].paid_amount) },
    });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not record fee payment" });
  } finally {
    client.release();
  }
}

async function getFeeSummary(req, res) {
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    const result = await pool.query(
      `SELECT fee_frequency,
         COUNT(*) FILTER (WHERE paid_amount<amount)::int AS pending_count,
         COALESCE(SUM(amount-paid_amount) FILTER (WHERE paid_amount<amount),0)::numeric AS pending_amount,
         COALESCE(SUM(paid_amount),0)::numeric AS received_amount,
         COUNT(*) FILTER (WHERE due_date<CURRENT_DATE AND paid_amount<amount)::int AS overdue_count
       FROM fees WHERE institute_id=$1 GROUP BY fee_frequency`,
      [req.user.instituteId],
    );
    const summary = {
      ONE_TIME: { pendingCount: 0, pendingAmount: 0, receivedAmount: 0, overdueCount: 0 },
      MONTHLY: { pendingCount: 0, pendingAmount: 0, receivedAmount: 0, overdueCount: 0 },
    };
    for (const row of result.rows) summary[row.fee_frequency] = {
      pendingCount: row.pending_count,
      pendingAmount: Number(row.pending_amount),
      receivedAmount: Number(row.received_amount),
      overdueCount: row.overdue_count,
    };
    return res.json({ success: true, data: summary });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not fetch fee summary" });
  }
}

async function getMyFees(req, res) {
  try {
    const student = await pool.query("SELECT id,institute_id FROM students WHERE user_id=$1", [req.user.userId]);
    if (!student.rowCount) return res.status(404).json({ success: false, message: "Student record not found" });
    await generateDueMonthlyFees(pool, student.rows[0].institute_id);
    // Keep fee listing available on installations that have not yet applied
    // migration 005. Payment submission still requires that migration.
    const submissionTable = await pool.query(
      "SELECT to_regclass('student_fee_payment_submissions') IS NOT NULL AS available",
    );
    const hasSubmissionsTable = submissionTable.rows[0].available;
    const balanceExpression = hasSubmissionsTable
      ? "(f.amount-f.paid_amount-COALESCE((SELECT SUM(r.amount) FROM student_fee_payment_submissions r WHERE r.fee_id=f.id AND r.status='PENDING'),0))"
      : "(f.amount-f.paid_amount)";
    const submissionsExpression = hasSubmissionsTable
      ? "COALESCE((SELECT json_agg(json_build_object('amount',r.amount,'payment_method',r.payment_method,'transaction_id',r.transaction_id,'status',r.status,'created_at',r.created_at) ORDER BY r.created_at DESC) FROM student_fee_payment_submissions r WHERE r.fee_id=f.id AND r.student_id=f.student_id),'[]'::json)"
      : "'[]'::json";
    const result = await pool.query(
      `SELECT f.id,f.title,f.amount,f.paid_amount,
         ${balanceExpression} AS balance,f.due_date,
         CASE WHEN f.paid_amount>=f.amount THEN 'PAID' WHEN f.due_date<CURRENT_DATE THEN 'OVERDUE'
              WHEN f.paid_amount>0 THEN 'PARTIAL' ELSE 'PENDING' END AS status,
         f.fee_frequency,f.billing_period_start,f.billing_period_end,
         ${submissionsExpression} AS submissions
       FROM fees f WHERE f.student_id=$1 ORDER BY f.due_date DESC NULLS LAST,f.created_at DESC`,
      [student.rows[0].id],
    );
    return res.json({ success: true, data: result.rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not load your fees" });
  }
}

async function submitMyFeePayment(req, res) {
  const { amount, paymentMethod = "UPI", transactionId } = req.body;
  try {
    const student = await pool.query("SELECT id,institute_id FROM students WHERE user_id=$1", [req.user.userId]);
    if (!student.rowCount) return res.status(404).json({ success: false, message: "Student record not found" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const feeResult = await client.query("SELECT * FROM fees WHERE id=$1 AND student_id=$2 FOR UPDATE", [req.params.feeId, student.rows[0].id]);
      if (!feeResult.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "Fee record not found" }); }
      const fee = feeResult.rows[0];
      const outstanding = await client.query("SELECT COALESCE(SUM(amount),0) AS total FROM student_fee_payment_submissions WHERE fee_id=$1 AND status='PENDING'", [fee.id]);
      const balance = Number(fee.amount) - Number(fee.paid_amount) - Number(outstanding.rows[0].total);
      const paymentAmount = Number(amount);
      if (!Number.isFinite(paymentAmount) || paymentAmount <= 0 || !Number.isInteger(paymentAmount * 100) || paymentAmount > balance) {
        await client.query("ROLLBACK");
        return res.status(400).json({ success: false, message: `Payment must be greater than zero and no more than ${Math.max(0, balance)}` });
      }
      const inserted = await client.query(
        `INSERT INTO student_fee_payment_submissions (institute_id,fee_id,student_id,student_user_id,amount,payment_method,transaction_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id,status`,
        [student.rows[0].institute_id, fee.id, student.rows[0].id, req.user.userId, paymentAmount, paymentMethod, transactionId || null],
      );
      await client.query("COMMIT");
      return res.status(201).json({ success: true, message: "Payment submitted for institute review", data: inserted.rows[0] });
    } catch (e) { await client.query("ROLLBACK"); throw e; }
    finally { client.release(); }
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not submit payment" });
  }
}

async function getPendingStudentPayments(req, res) {
  try {
    const submissionTable = await pool.query(
      "SELECT to_regclass('student_fee_payment_submissions') IS NOT NULL AS available",
    );
    if (!submissionTable.rows[0].available) {
      return res.status(503).json({
        success: false,
        message:
          "Student payment submissions are not configured. Apply database/migrations/005_student_fee_submissions.sql.",
      });
    }

    const result = await pool.query(
      `SELECT r.id,r.fee_id,r.amount,r.payment_method,r.transaction_id,r.created_at,
         s.admission_number,u.name AS student_name,f.title AS fee_title
       FROM student_fee_payment_submissions r JOIN students s ON s.id=r.student_id
       JOIN users u ON u.id=s.user_id JOIN fees f ON f.id=r.fee_id
       WHERE r.institute_id=$1 AND r.status='PENDING' ORDER BY r.created_at`,
      [req.user.instituteId],
    );
    return res.json({ success: true, data: result.rows });
  } catch (e) { console.error(e); return res.status(500).json({ success: false, message: "Could not fetch submitted payments" }); }
}

async function approveStudentPayment(req, res) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const submissionResult = await client.query("SELECT * FROM student_fee_payment_submissions WHERE id=$1 AND institute_id=$2 FOR UPDATE", [req.params.submissionId, req.user.instituteId]);
    if (!submissionResult.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ success: false, message: "Submitted payment not found" }); }
    const submission = submissionResult.rows[0];
    if (submission.status !== "PENDING") { await client.query("ROLLBACK"); return res.status(409).json({ success: false, message: "Payment has already been reviewed" }); }
    const feeResult = await client.query("SELECT * FROM fees WHERE id=$1 FOR UPDATE", [submission.fee_id]);
    const fee = feeResult.rows[0];
    if (Number(submission.amount) > Number(fee.amount) - Number(fee.paid_amount)) { await client.query("ROLLBACK"); return res.status(409).json({ success: false, message: "Submitted amount is greater than the remaining balance" }); }
    const paymentDate = new Date().toISOString().slice(0, 10);
    const receiptNumber = await nextReceiptNumber(client, submission.institute_id, paymentDate);
    await client.query(
      `INSERT INTO payments (
         institute_id,fee_id,student_id,student_user_id,amount,payment_method,transaction_id,payment_date,
         receipt_number,recorded_by,fee_title_snapshot,fee_frequency_snapshot,
         billing_period_start_snapshot,billing_period_end_snapshot,balance_after
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        submission.institute_id, submission.fee_id, submission.student_id, submission.student_user_id,
        submission.amount, submission.payment_method, submission.transaction_id, paymentDate,
        receiptNumber, req.user.userId, fee.title, fee.fee_frequency,
        fee.billing_period_start, fee.billing_period_end,
        Number((Number(fee.amount) - Number(fee.paid_amount) - Number(submission.amount)).toFixed(2)),
      ],
    );
    const paidAmount = Number((Number(fee.paid_amount) + Number(submission.amount)).toFixed(2));
    await client.query("UPDATE fees SET paid_amount=$1,status=CASE WHEN $1>=amount THEN 'PAID'::fee_status WHEN due_date<CURRENT_DATE THEN 'OVERDUE'::fee_status ELSE 'PARTIAL'::fee_status END WHERE id=$2", [paidAmount, fee.id]);
    await client.query("UPDATE student_fee_payment_submissions SET status='APPROVED',reviewed_at=CURRENT_TIMESTAMP,reviewed_by=$1 WHERE id=$2", [req.user.userId, submission.id]);
    await client.query("COMMIT");
    return res.json({ success: true, message: "Student payment confirmed" });
  } catch (e) { await client.query("ROLLBACK"); console.error(e); return res.status(500).json({ success: false, message: "Could not confirm submitted payment" }); }
  finally { client.release(); }
}

async function getFeeDashboard(req, res) {
  const range = getDateRange(req.query);
  if (range.error) return res.status(400).json({ success: false, message: range.error });
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    const result = await pool.query(
      `WITH collection AS (
         SELECT COALESCE(SUM(CASE WHEN payment_type='REFUND' THEN -amount ELSE amount END),0) AS total,
           COUNT(DISTINCT student_id) FILTER (WHERE payment_type='PAYMENT') AS students
         FROM payments
         WHERE institute_id=$1
           AND payment_date >= COALESCE($2::date,date_trunc('month',CURRENT_DATE)::date)
           AND payment_date <= COALESCE($3::date,CURRENT_DATE)
       ), balances AS (
         SELECT COALESCE(SUM(GREATEST(0,amount-paid_amount)),0) AS outstanding,
           COUNT(DISTINCT student_id) FILTER (WHERE due_date<CURRENT_DATE AND paid_amount<amount) AS overdue_students
         FROM fees WHERE institute_id=$1
       )
       SELECT collection.total::numeric AS collection,
         collection.students::int AS collected_students,
         balances.outstanding::numeric AS outstanding,
         balances.overdue_students::int AS overdue_students,
         COALESCE($2::date,date_trunc('month',CURRENT_DATE)::date) AS start_date,
         COALESCE($3::date,CURRENT_DATE) AS end_date
       FROM collection CROSS JOIN balances`,
      [req.user.instituteId, range.startDate || null, range.endDate || null],
    );
    const row = result.rows[0];
    return res.json({
      success: true,
      data: {
        totalCollection: Number(row.collection),
        totalOutstanding: Number(row.outstanding),
        collectedStudents: row.collected_students,
        overdueStudents: row.overdue_students,
        startDate: row.start_date,
        endDate: row.end_date,
      },
    });
  } catch (error) {
    console.error("Fetch fee dashboard error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch fee dashboard" });
  }
}

async function getFeeTransactions(req, res) {
  const range = getDateRange(req.query);
  if (range.error) return res.status(400).json({ success: false, message: range.error });
  const status = String(req.query.status || "").toUpperCase();
  const frequency = String(req.query.frequency || "").toUpperCase();
  const batchId = req.query.batchId || "";
  if (status && !["PENDING", "PAID", "PARTIAL", "OVERDUE"].includes(status)) {
    return res.status(400).json({ success: false, message: "Invalid fee status" });
  }
  if (frequency && !FEE_FREQUENCIES.has(frequency)) {
    return res.status(400).json({ success: false, message: "Invalid fee frequency" });
  }
  if (batchId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(batchId)) {
    return res.status(400).json({ success: false, message: "Invalid batch" });
  }
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    const params = [req.user.instituteId];
    const filters = ["f.institute_id=$1"];
    if (status) filters.push(`${feeStatusSql()}=$${params.push(status)}`);
    if (frequency) filters.push(`f.fee_frequency=$${params.push(frequency)}`);
    if (batchId) filters.push(`s.fee_batch_id=$${params.push(batchId)}::uuid`);
    if (range.startDate) filters.push(`f.due_date >= $${params.push(range.startDate)}::date`);
    if (range.endDate) filters.push(`f.due_date <= $${params.push(range.endDate)}::date`);
    const search = String(req.query.search || "").trim().slice(0, 120);
    if (search) {
      const searchParam = `$${params.push(`%${search}%`)}`;
      filters.push(`(u.name ILIKE ${searchParam} OR s.admission_number ILIKE ${searchParam})`);
    }
    const result = await pool.query(
      `SELECT f.id AS fee_id,f.title,f.fee_type,f.fee_frequency,f.amount,f.paid_amount,
         GREATEST(0,f.amount-f.paid_amount) AS balance,f.due_date,
         ${feeStatusSql()} AS status,f.billing_period_start,f.billing_period_end,
         f.installment_number,f.installment_count,f.discount_amount,f.scholarship_amount,
         s.id AS student_id,s.admission_number,u.name AS student_name,u.phone,
         b.id AS batch_id,b.name AS batch_name,c.name AS course_name
       FROM fees f JOIN students s ON s.id=f.student_id JOIN users u ON u.id=s.user_id
       LEFT JOIN batches b ON b.id=s.fee_batch_id
       LEFT JOIN courses c ON c.id=b.course_id
       WHERE ${filters.join(" AND ")}
       ORDER BY f.due_date ASC NULLS LAST,u.name,f.created_at DESC
       LIMIT 500`,
      params,
    );
    return res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Fetch fee transactions error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch fee transactions" });
  }
}

async function getPaymentHistory(req, res) {
  const range = getDateRange(req.query);
  if (range.error) return res.status(400).json({ success: false, message: range.error });
  try {
    const params = [req.user.instituteId];
    const filters = ["p.institute_id=$1"];
    if (range.startDate) filters.push(`p.payment_date >= $${params.push(range.startDate)}::date`);
    if (range.endDate) filters.push(`p.payment_date <= $${params.push(range.endDate)}::date`);
    const paymentMethod = String(req.query.paymentMethod || "").trim().toUpperCase();
    if (paymentMethod) {
      if (!PAYMENT_METHODS.has(paymentMethod)) {
        return res.status(400).json({ success: false, message: "Invalid payment method" });
      }
      filters.push(`p.payment_method=$${params.push(paymentMethod)}`);
    }
    const search = String(req.query.search || "").trim().slice(0, 120);
    if (search) {
      const searchParam = `$${params.push(`%${search}%`)}`;
      filters.push(`(u.name ILIKE ${searchParam} OR s.admission_number ILIKE ${searchParam} OR p.receipt_number ILIKE ${searchParam})`);
    }
    const result = await pool.query(
      `SELECT p.id,p.receipt_number,p.payment_type,p.original_payment_id,p.amount,p.payment_method,
         p.transaction_id,p.payment_date,p.created_at,p.remarks,p.fee_title_snapshot,p.fee_frequency_snapshot,
         p.billing_period_start_snapshot,p.billing_period_end_snapshot,p.balance_after,
         s.id AS student_id,s.admission_number,u.name AS student_name,
         recorder.name AS recorded_by,b.name AS batch_name,c.name AS course_name
       FROM payments p
       JOIN students s ON s.id=p.student_id JOIN users u ON u.id=s.user_id
       LEFT JOIN users recorder ON recorder.id=p.recorded_by
       LEFT JOIN batches b ON b.id=s.fee_batch_id LEFT JOIN courses c ON c.id=b.course_id
       WHERE ${filters.join(" AND ")}
       ORDER BY p.payment_date DESC,p.created_at DESC
       LIMIT 500`,
      params,
    );
    return res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Fetch payment history error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch payment history" });
  }
}

async function getPaymentDetails(req, res) {
  try {
    const result = await pool.query(
      `SELECT p.*,s.admission_number,u.name AS student_name,u.phone,
         recorder.name AS recorded_by,b.name AS batch_name,c.name AS course_name,
         i.name AS institute_name,i.email AS institute_email,i.phone AS institute_phone,i.address AS institute_address
       FROM payments p JOIN students s ON s.id=p.student_id JOIN users u ON u.id=s.user_id
       JOIN institutes i ON i.id=p.institute_id
       LEFT JOIN users recorder ON recorder.id=p.recorded_by
       LEFT JOIN batches b ON b.id=s.fee_batch_id LEFT JOIN courses c ON c.id=b.course_id
       WHERE p.id=$1 AND p.institute_id=$2`,
      [req.params.paymentId, req.user.instituteId],
    );
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Payment not found" });
    return res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Fetch payment details error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch payment details" });
  }
}

async function refundPayment(req, res) {
  const { amount, reason, idempotencyKey } = req.body || {};
  const refundAmount = Number(amount);
  if (
    !Number.isFinite(refundAmount) ||
    refundAmount <= 0 ||
    !Number.isInteger(refundAmount * 100) ||
    typeof reason !== "string" ||
    !reason.trim() ||
    reason.length > 2000 ||
    (idempotencyKey != null && (typeof idempotencyKey !== "string" || idempotencyKey.length > 100))
  ) {
    return res.status(400).json({ success: false, message: "Provide a valid refund amount and reason" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (idempotencyKey) {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [req.user.instituteId, idempotencyKey]);
      const existing = await client.query(
        "SELECT * FROM payments WHERE institute_id=$1 AND idempotency_key=$2",
        [req.user.instituteId, idempotencyKey],
      );
      if (existing.rowCount) {
        const refund = existing.rows[0];
        if (refund.payment_type !== "REFUND" || refund.original_payment_id !== req.params.paymentId || Number(refund.amount) !== refundAmount) {
          await client.query("ROLLBACK");
          return res.status(409).json({ success: false, message: "This refund request key was already used" });
        }
        await client.query("COMMIT");
        return res.json({ success: true, message: "Refund was already recorded", data: refund });
      }
    }
    const originalResult = await client.query(
      `SELECT * FROM payments WHERE id=$1 AND institute_id=$2 AND payment_type='PAYMENT' FOR UPDATE`,
      [req.params.paymentId, req.user.instituteId],
    );
    if (!originalResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Original payment not found" });
    }
    const original = originalResult.rows[0];
    const refundedResult = await client.query(
      "SELECT COALESCE(SUM(amount),0) AS refunded FROM payments WHERE original_payment_id=$1 AND payment_type='REFUND'",
      [original.id],
    );
    const refundable = Number(original.amount) - Number(refundedResult.rows[0].refunded);
    if (refundAmount > refundable) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: `Refund cannot exceed ${Math.max(0, refundable)}` });
    }
    let fee = null;
    if (original.fee_id) {
      const feeResult = await client.query("SELECT * FROM fees WHERE id=$1 AND institute_id=$2 FOR UPDATE", [original.fee_id, req.user.instituteId]);
      fee = feeResult.rows[0] || null;
      if (fee && refundAmount > Number(fee.paid_amount)) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "Refund exceeds the fee's recorded paid balance" });
      }
    }
    const paymentDate = new Date().toISOString().slice(0, 10);
    const receiptNumber = await nextReceiptNumber(client, req.user.instituteId, paymentDate);
    const inserted = await client.query(
      `INSERT INTO payments (
         institute_id,fee_id,student_id,student_user_id,amount,payment_method,transaction_id,payment_date,
         receipt_number,payment_type,original_payment_id,recorded_by,remarks,fee_title_snapshot,
         fee_frequency_snapshot,billing_period_start_snapshot,billing_period_end_snapshot,idempotency_key,balance_after
       ) VALUES ($1,$2,$3,$4,$5,'OTHER',$6,$7,$8,'REFUND',$9,$10,$11,$12,$13,$14,$15,$16,$17)
       RETURNING *`,
      [
        req.user.instituteId, original.fee_id, original.student_id, original.student_user_id,
        refundAmount, original.transaction_id, paymentDate, receiptNumber, original.id,
        req.user.userId, reason.trim(), original.fee_title_snapshot, original.fee_frequency_snapshot,
        original.billing_period_start_snapshot, original.billing_period_end_snapshot, idempotencyKey || null,
        fee ? Number((Number(fee.amount) - Number(fee.paid_amount) + refundAmount).toFixed(2)) : null,
      ],
    );
    if (fee) {
      const paidAmount = Number((Number(fee.paid_amount) - refundAmount).toFixed(2));
      await client.query(
        `UPDATE fees SET paid_amount=$1,
           status=CASE WHEN $1>=amount THEN 'PAID'::fee_status
             WHEN due_date<CURRENT_DATE THEN 'OVERDUE'::fee_status
             WHEN $1>0 THEN 'PARTIAL'::fee_status ELSE 'PENDING'::fee_status END
         WHERE id=$2`,
        [paidAmount, fee.id],
      );
    }
    await client.query("COMMIT");
    return res.status(201).json({ success: true, message: "Refund recorded", data: inserted.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Record fee refund error:", error);
    return res.status(500).json({ success: false, message: "Could not record refund" });
  } finally {
    client.release();
  }
}

async function getFeeStructures(req, res) {
  try {
    const result = await pool.query(
      `SELECT fs.*,c.name AS course_name,b.name AS batch_name
       FROM fee_structures fs
       LEFT JOIN courses c ON c.id=fs.course_id AND c.institute_id=fs.institute_id
       LEFT JOIN batches b ON b.id=fs.batch_id AND b.institute_id=fs.institute_id
       WHERE fs.institute_id=$1
       ORDER BY fs.active DESC,fs.created_at DESC`,
      [req.user.instituteId],
    );
    return res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Fetch fee structures error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch fee structures" });
  }
}

function validateStructureInput(body) {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const amount = Number(body.amount);
  const feeType = String(body.feeType || "TUITION").toUpperCase();
  const feeFrequency = String(body.feeFrequency || "").toUpperCase();
  const customIntervalMonths = body.customIntervalMonths == null || body.customIntervalMonths === ""
    ? null
    : Number(body.customIntervalMonths);
  const installmentCount = body.installmentCount == null || body.installmentCount === ""
    ? 1
    : Number(body.installmentCount);
  const dueDay = body.dueDay == null || body.dueDay === "" ? 1 : Number(body.dueDay);
  const courseId = body.courseId || null;
  const batchId = body.batchId || null;
  if (
    !title || title.length > 255 ||
    !Number.isFinite(amount) || amount <= 0 || amount > 99999999.99 || !Number.isInteger(amount * 100) ||
    !FEE_TYPES.has(feeType) ||
    !FEE_FREQUENCIES.has(feeFrequency) ||
    !Number.isInteger(installmentCount) || installmentCount < 1 || installmentCount > 120 ||
    !Number.isInteger(dueDay) || dueDay < 1 || dueDay > 28 ||
    (feeFrequency === "CUSTOM" && (!Number.isInteger(customIntervalMonths) || customIntervalMonths < 1 || customIntervalMonths > 120)) ||
    (feeFrequency !== "CUSTOM" && customIntervalMonths != null) ||
    (feeFrequency === "ONE_TIME" && installmentCount !== 1) ||
    (!courseId && !batchId) ||
    (courseId && (typeof courseId !== "string" || !UUID_PATTERN.test(courseId))) ||
    (batchId && (typeof batchId !== "string" || !UUID_PATTERN.test(batchId)))
  ) {
    return { error: "Enter a valid fee title, amount, fee type, frequency, schedule, and course or batch" };
  }
  return { value: { title, amount, feeType, feeFrequency, customIntervalMonths, installmentCount, dueDay, courseId, batchId } };
}

async function createFeeStructure(req, res) {
  const parsed = validateStructureInput(req.body || {});
  if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });
  const { title, amount, feeType, feeFrequency, customIntervalMonths, installmentCount, dueDay, courseId, batchId } = parsed.value;
  try {
    if (courseId) {
      const course = await pool.query("SELECT id FROM courses WHERE id=$1 AND institute_id=$2", [courseId, req.user.instituteId]);
      if (!course.rowCount) return res.status(400).json({ success: false, message: "Select a course from this institute" });
    }
    if (batchId) {
      const batch = await pool.query("SELECT id,course_id FROM batches WHERE id=$1 AND institute_id=$2", [batchId, req.user.instituteId]);
      if (!batch.rowCount || (courseId && batch.rows[0].course_id !== courseId)) {
        return res.status(400).json({ success: false, message: "Select a batch that belongs to the selected course and institute" });
      }
    }
    const result = await pool.query(
      `INSERT INTO fee_structures (
         institute_id,course_id,batch_id,title,fee_type,fee_frequency,amount,
         custom_interval_months,installment_count,due_day,created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        req.user.instituteId, courseId, batchId, title, feeType, feeFrequency, amount,
        customIntervalMonths, installmentCount, dueDay, req.user.userId,
      ],
    );
    return res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Create fee structure error:", error);
    return res.status(500).json({ success: false, message: "Could not create fee structure" });
  }
}

async function setFeeStructureStatus(req, res) {
  if (typeof req.body?.active !== "boolean") {
    return res.status(400).json({ success: false, message: "Provide active as true or false" });
  }
  try {
    const result = await pool.query(
      `UPDATE fee_structures SET active=$1,updated_at=CURRENT_TIMESTAMP
       WHERE id=$2 AND institute_id=$3 RETURNING *`,
      [req.body.active, req.params.structureId, req.user.instituteId],
    );
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Fee structure not found" });
    return res.json({ success: true, data: result.rows[0] });
  } catch (error) {
    console.error("Update fee structure status error:", error);
    return res.status(500).json({ success: false, message: "Could not update fee structure" });
  }
}

async function assignFeeStructure(req, res) {
  const { studentIds, startDate, discountAmount = 0, scholarshipAmount = 0 } = req.body || {};
  const discount = Number(discountAmount);
  const scholarship = Number(scholarshipAmount);
  if (
    !Array.isArray(studentIds) || !studentIds.length || studentIds.length > 200 ||
    studentIds.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id)) ||
    new Set(studentIds).size !== studentIds.length ||
    !isIsoDate(startDate) ||
    !Number.isFinite(discount) || discount < 0 || !Number.isInteger(discount * 100) ||
    !Number.isFinite(scholarship) || scholarship < 0 || !Number.isInteger(scholarship * 100)
  ) {
    return res.status(400).json({ success: false, message: "Provide valid students, start date, discount, and scholarship amounts" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const structureResult = await client.query(
      "SELECT * FROM fee_structures WHERE id=$1 AND institute_id=$2 AND active=TRUE FOR UPDATE",
      [req.params.structureId, req.user.instituteId],
    );
    if (!structureResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Active fee structure not found" });
    }
    const structure = structureResult.rows[0];
    if (discount + scholarship >= Number(structure.amount)) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: "Discount and scholarship must be less than the fee amount" });
    }
    const studentsResult = await client.query(
      `SELECT s.id,s.user_id FROM students s
       LEFT JOIN batches b ON b.id=s.fee_batch_id AND b.institute_id=s.institute_id
       WHERE s.institute_id=$1 AND s.id=ANY($2::uuid[])
         AND ($3::uuid IS NULL OR s.fee_batch_id=$3)
         AND ($4::uuid IS NULL OR b.course_id=$4)
       FOR UPDATE OF s`,
      [req.user.instituteId, studentIds, structure.batch_id, structure.course_id],
    );
    if (studentsResult.rowCount !== studentIds.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: "Every selected student must belong to this institute and the selected course or batch" });
    }
    const assignmentIds = [];
    const intervalMonths = {
      MONTHLY: 1,
      QUARTERLY: 3,
      HALF_YEARLY: 6,
      CUSTOM: Number(structure.custom_interval_months),
    };
    const installmentCount = structure.fee_frequency === "ONE_TIME" ? 1 : Number(structure.installment_count);
    const netTotal = Number((Number(structure.amount) - discount - scholarship).toFixed(2));
    const installmentAmounts = splitMoney(netTotal, installmentCount);
    const discounts = splitMoney(discount, installmentCount);
    const scholarships = splitMoney(scholarship, installmentCount);
    for (const student of studentsResult.rows) {
      const assignmentResult = await client.query(
        `INSERT INTO fee_structure_assignments (
           institute_id,fee_structure_id,student_id,start_date,discount_amount,scholarship_amount,created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (fee_structure_id,student_id,start_date) DO NOTHING
         RETURNING id`,
        [req.user.instituteId, structure.id, student.id, startDate, discount, scholarship, req.user.userId],
      );
      if (!assignmentResult.rowCount) {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "This fee structure is already assigned to a selected student for that start date" });
      }
      const assignmentId = assignmentResult.rows[0].id;
      assignmentIds.push(assignmentId);
      for (let index = 0; index < installmentCount; index += 1) {
        const monthOffset = index * (intervalMonths[structure.fee_frequency] || 0);
        const periodStart = addMonths(startDate, monthOffset);
        const nextPeriodStart = addMonths(startDate, monthOffset + (intervalMonths[structure.fee_frequency] || 0));
        const dueDate = addMonths(startDate, monthOffset, Number(structure.due_day));
        const periodEndDate = installmentCount === 1
          ? periodStart
          : new Date(new Date(`${nextPeriodStart}T00:00:00.000Z`).getTime() - 86400000).toISOString().slice(0, 10);
        await client.query(
          `INSERT INTO fees (
             institute_id,student_id,title,amount,paid_amount,due_date,status,fee_frequency,
             billing_period_start,billing_period_end,fee_type,fee_structure_id,fee_structure_assignment_id,
             installment_number,installment_count,discount_amount,scholarship_amount
           ) VALUES ($1,$2,$3,$4,0,$5,'PENDING',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            req.user.instituteId, student.id, structure.title, installmentAmounts[index], dueDate,
            structure.fee_frequency, periodStart, periodEndDate, structure.fee_type, structure.id,
            assignmentId, index + 1, installmentCount, discounts[index], scholarships[index],
          ],
        );
        if (discounts[index] > 0) {
          await client.query(
            `INSERT INTO student_fee_adjustments (institute_id,student_id,fee_id,adjustment_type,amount,reason,recorded_by)
             VALUES ($1,$2,(SELECT id FROM fees WHERE fee_structure_assignment_id=$3 AND installment_number=$4),
               'DISCOUNT',$5,'Fee structure discount',$6)`,
            [req.user.instituteId, student.id, assignmentId, index + 1, discounts[index], req.user.userId],
          );
        }
        if (scholarships[index] > 0) {
          await client.query(
            `INSERT INTO student_fee_adjustments (institute_id,student_id,fee_id,adjustment_type,amount,reason,recorded_by)
             VALUES ($1,$2,(SELECT id FROM fees WHERE fee_structure_assignment_id=$3 AND installment_number=$4),
               'SCHOLARSHIP',$5,'Fee structure scholarship',$6)`,
            [req.user.instituteId, student.id, assignmentId, index + 1, scholarships[index], req.user.userId],
          );
        }
      }
    }
    await client.query("COMMIT");
    return res.status(201).json({ success: true, data: { assignedStudents: studentsResult.rowCount, assignmentIds } });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Assign fee structure error:", error);
    return res.status(500).json({ success: false, message: "Could not assign fee structure" });
  } finally {
    client.release();
  }
}

async function applyStudentFeeAdjustment(req, res) {
  const { adjustmentType, amount, reason } = req.body || {};
  const adjustment = Number(amount);
  if (
    !["DISCOUNT", "SCHOLARSHIP"].includes(adjustmentType) ||
    !Number.isFinite(adjustment) || adjustment <= 0 || !Number.isInteger(adjustment * 100) ||
    typeof reason !== "string" || !reason.trim() || reason.length > 500
  ) {
    return res.status(400).json({ success: false, message: "Provide a valid adjustment type, amount, and reason" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const feeResult = await client.query(
      `SELECT * FROM fees WHERE id=$1 AND student_id=$2 AND institute_id=$3 FOR UPDATE`,
      [req.params.feeId, req.params.studentId, req.user.instituteId],
    );
    if (!feeResult.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Student fee item not found" });
    }
    const fee = feeResult.rows[0];
    const available = Number(fee.amount) - Number(fee.paid_amount);
    if (adjustment > available) {
      await client.query("ROLLBACK");
      return res.status(400).json({ success: false, message: `Adjustment cannot exceed the unpaid balance of ${Math.max(0, available)}` });
    }
    const updatedAmount = Number((Number(fee.amount) - adjustment).toFixed(2));
    await client.query(
      `UPDATE fees SET amount=$1,
         discount_amount=discount_amount+CASE WHEN $2='DISCOUNT' THEN $3 ELSE 0 END,
         scholarship_amount=scholarship_amount+CASE WHEN $2='SCHOLARSHIP' THEN $3 ELSE 0 END,
         status=CASE WHEN $1<=paid_amount THEN 'PAID'::fee_status
           WHEN due_date<CURRENT_DATE THEN 'OVERDUE'::fee_status
           WHEN paid_amount>0 THEN 'PARTIAL'::fee_status ELSE 'PENDING'::fee_status END
       WHERE id=$4`,
      [updatedAmount, adjustmentType, adjustment, fee.id],
    );
    const result = await client.query(
      `INSERT INTO student_fee_adjustments (institute_id,student_id,fee_id,adjustment_type,amount,reason,recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [req.user.instituteId, req.params.studentId, fee.id, adjustmentType, adjustment, reason.trim(), req.user.userId],
    );
    await client.query("COMMIT");
    return res.status(201).json({ success: true, data: result.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Apply student fee adjustment error:", error);
    return res.status(500).json({ success: false, message: "Could not apply fee adjustment" });
  } finally {
    client.release();
  }
}

async function getFeeReport(req, res) {
  const range = getDateRange(req.query);
  if (range.error) return res.status(400).json({ success: false, message: range.error });
  const reportType = String(req.query.type || "daily_collection").toLowerCase();
  const supportedReports = new Set([
    "daily_collection",
    "monthly_collection",
    "outstanding_fees",
    "overdue_fees",
    "batch_collection",
    "student_ledger",
    "payment_mode",
    "adjustments_refunds",
  ]);
  if (!supportedReports.has(reportType)) {
    return res.status(400).json({ success: false, message: "Invalid fee report type" });
  }
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    let result;
    if (reportType === "daily_collection" || reportType === "monthly_collection") {
      const period = reportType === "daily_collection"
        ? "payment_date"
        : "date_trunc('month',payment_date)::date";
      result = await pool.query(
        `SELECT ${period} AS period,
           SUM(CASE WHEN payment_type='REFUND' THEN -amount ELSE amount END)::numeric AS net_collection,
           COUNT(*) FILTER (WHERE payment_type='PAYMENT')::int AS payments,
           COUNT(DISTINCT student_id) FILTER (WHERE payment_type='PAYMENT')::int AS students
         FROM payments WHERE institute_id=$1
           AND payment_date>=COALESCE($2::date,'-infinity'::date)
           AND payment_date<=COALESCE($3::date,'infinity'::date)
         GROUP BY period ORDER BY period DESC LIMIT 500`,
        [req.user.instituteId, range.startDate || null, range.endDate || null],
      );
    } else if (reportType === "outstanding_fees" || reportType === "overdue_fees") {
      const statusFilter = reportType === "overdue_fees" ? "AND f.due_date<CURRENT_DATE" : "";
      result = await pool.query(
        `SELECT s.admission_number,u.name AS student_name,b.name AS batch_name,f.title AS fee_item,
           f.fee_frequency,f.due_date,f.amount AS total_fee,f.paid_amount AS received,
           GREATEST(0,f.amount-f.paid_amount) AS balance,${feeStatusSql()} AS status
         FROM fees f JOIN students s ON s.id=f.student_id JOIN users u ON u.id=s.user_id
         LEFT JOIN batches b ON b.id=s.fee_batch_id
         WHERE f.institute_id=$1 AND f.paid_amount<f.amount ${statusFilter}
           AND ($2::date IS NULL OR f.due_date>=$2::date)
           AND ($3::date IS NULL OR f.due_date<=$3::date)
         ORDER BY f.due_date ASC NULLS LAST,u.name LIMIT 500`,
        [req.user.instituteId, range.startDate || null, range.endDate || null],
      );
    } else if (reportType === "batch_collection") {
      result = await pool.query(
        `WITH collections AS (
           SELECT s.fee_batch_id,
             SUM(CASE WHEN p.payment_type='REFUND' THEN -p.amount ELSE p.amount END)::numeric AS net_collection
           FROM payments p JOIN students s ON s.id=p.student_id AND s.institute_id=p.institute_id
           WHERE p.institute_id=$1 AND p.payment_date>=COALESCE($2::date,'-infinity'::date)
             AND p.payment_date<=COALESCE($3::date,'infinity'::date)
           GROUP BY s.fee_batch_id
         ), balances AS (
           SELECT fee_batch_id,SUM(amount)::numeric AS billed,SUM(paid_amount)::numeric AS received,
             SUM(GREATEST(0,amount-paid_amount))::numeric AS outstanding
           FROM fees WHERE institute_id=$1 GROUP BY fee_batch_id
         )
         SELECT COALESCE(b.name,'No batch') AS batch,COALESCE(collections.net_collection,0)::numeric AS net_collection,
           COALESCE(balances.billed,0)::numeric AS total_billed,
           COALESCE(balances.received,0)::numeric AS received,
           COALESCE(balances.outstanding,0)::numeric AS outstanding
         FROM batches b
         FULL OUTER JOIN collections ON collections.fee_batch_id=b.id
         FULL OUTER JOIN balances ON balances.fee_batch_id=COALESCE(b.id,collections.fee_batch_id)
         WHERE b.institute_id=$1 OR b.id IS NULL
         ORDER BY batch LIMIT 500`,
        [req.user.instituteId, range.startDate || null, range.endDate || null],
      );
    } else if (reportType === "student_ledger") {
      result = await pool.query(
        `SELECT p.receipt_number,p.payment_date,s.admission_number,u.name AS student_name,
           p.payment_type,p.amount,p.payment_method,p.transaction_id,p.fee_title_snapshot AS fee_item,
           p.remarks,recorder.name AS recorded_by
         FROM payments p JOIN students s ON s.id=p.student_id JOIN users u ON u.id=s.user_id
         LEFT JOIN users recorder ON recorder.id=p.recorded_by
         WHERE p.institute_id=$1 AND p.payment_date>=COALESCE($2::date,'-infinity'::date)
           AND p.payment_date<=COALESCE($3::date,'infinity'::date)
         ORDER BY p.payment_date DESC,p.created_at DESC LIMIT 500`,
        [req.user.instituteId, range.startDate || null, range.endDate || null],
      );
    } else if (reportType === "payment_mode") {
      result = await pool.query(
        `SELECT payment_method,
           SUM(CASE WHEN payment_type='REFUND' THEN -amount ELSE amount END)::numeric AS net_collection,
           COUNT(*) FILTER (WHERE payment_type='PAYMENT')::int AS payments,
           COUNT(*) FILTER (WHERE payment_type='REFUND')::int AS refunds
         FROM payments WHERE institute_id=$1
           AND payment_date>=COALESCE($2::date,'-infinity'::date)
           AND payment_date<=COALESCE($3::date,'infinity'::date)
         GROUP BY payment_method ORDER BY net_collection DESC LIMIT 100`,
        [req.user.instituteId, range.startDate || null, range.endDate || null],
      );
    } else {
      result = await pool.query(
        `SELECT adjustment_date,student_name,admission_number,fee_item,entry_type,amount,reason
         FROM (
           SELECT a.created_at::date AS adjustment_date,u.name AS student_name,s.admission_number,
             COALESCE(f.title,'Deleted fee item') AS fee_item,a.adjustment_type AS entry_type,
             a.amount,a.reason
           FROM student_fee_adjustments a JOIN students s ON s.id=a.student_id
           JOIN users u ON u.id=s.user_id LEFT JOIN fees f ON f.id=a.fee_id
           WHERE a.institute_id=$1 AND a.created_at::date>=COALESCE($2::date,'-infinity'::date)
             AND a.created_at::date<=COALESCE($3::date,'infinity'::date)
           UNION ALL
           SELECT p.payment_date,u.name,s.admission_number,
             COALESCE(p.fee_title_snapshot,'Deleted fee item'),'REFUND',p.amount,p.remarks
           FROM payments p JOIN students s ON s.id=p.student_id JOIN users u ON u.id=s.user_id
           WHERE p.institute_id=$1 AND p.payment_type='REFUND'
             AND p.payment_date>=COALESCE($2::date,'-infinity'::date)
             AND p.payment_date<=COALESCE($3::date,'infinity'::date)
         ) entries ORDER BY adjustment_date DESC,student_name LIMIT 500`,
        [req.user.instituteId, range.startDate || null, range.endDate || null],
      );
    }
    return res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Fetch fee report error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch fee report" });
  }
}

async function getFeeReminders(req, res) {
  const daysAhead = Number(req.query.daysAhead ?? 7);
  if (!Number.isInteger(daysAhead) || daysAhead < 0 || daysAhead > 90) {
    return res.status(400).json({ success: false, message: "Reminder range must be between 0 and 90 days" });
  }
  try {
    await generateDueMonthlyFees(pool, req.user.instituteId);
    const result = await pool.query(
      `SELECT f.id AS fee_id,f.title AS fee_item,f.due_date,
         CASE WHEN f.due_date<CURRENT_DATE THEN 'OVERDUE'
              WHEN f.due_date=CURRENT_DATE THEN 'DUE_TODAY' ELSE 'UPCOMING' END AS reminder_status,
         s.id AS student_id,s.admission_number,u.name AS student_name,u.phone,
         GREATEST(0,f.amount-f.paid_amount)::numeric AS balance
       FROM fees f JOIN students s ON s.id=f.student_id JOIN users u ON u.id=s.user_id
       WHERE f.institute_id=$1 AND f.paid_amount<f.amount
         AND (f.due_date<CURRENT_DATE OR f.due_date<=CURRENT_DATE+$2::int)
       ORDER BY CASE WHEN f.due_date<CURRENT_DATE THEN 0 WHEN f.due_date=CURRENT_DATE THEN 1 ELSE 2 END,
         f.due_date,u.name LIMIT 500`,
      [req.user.instituteId, daysAhead],
    );
    return res.json({ success: true, data: result.rows, deliveryConfigured: false });
  } catch (error) {
    console.error("Fetch fee reminders error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch fee reminders" });
  }
}

module.exports = {
  getPendingFees,
  getStudentFees,
  receiveFee,
  getFeeSummary,
  getFeeDashboard,
  getFeeTransactions,
  getPaymentHistory,
  getPaymentDetails,
  refundPayment,
  getFeeStructures,
  createFeeStructure,
  setFeeStructureStatus,
  assignFeeStructure,
  applyStudentFeeAdjustment,
  getFeeReport,
  getFeeReminders,
  getMyFees,
  submitMyFeePayment,
  getPendingStudentPayments,
  approveStudentPayment,
};
