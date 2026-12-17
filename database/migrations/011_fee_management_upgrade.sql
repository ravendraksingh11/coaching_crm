ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS receipt_number VARCHAR(80),
  ADD COLUMN IF NOT EXISTS payment_type VARCHAR(16) NOT NULL DEFAULT 'PAYMENT',
  ADD COLUMN IF NOT EXISTS original_payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS remarks TEXT,
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100),
  ADD COLUMN IF NOT EXISTS fee_title_snapshot VARCHAR(255),
  ADD COLUMN IF NOT EXISTS fee_frequency_snapshot VARCHAR(20),
  ADD COLUMN IF NOT EXISTS billing_period_start_snapshot DATE,
  ADD COLUMN IF NOT EXISTS billing_period_end_snapshot DATE,
  ADD COLUMN IF NOT EXISTS balance_after NUMERIC(10,2);

UPDATE payments
SET receipt_number = 'LEGACY-' || REPLACE(id::text, '-', '')
WHERE receipt_number IS NULL;

UPDATE payments p
SET fee_title_snapshot = f.title,
    fee_frequency_snapshot = f.fee_frequency,
    billing_period_start_snapshot = f.billing_period_start,
    billing_period_end_snapshot = f.billing_period_end
FROM fees f
WHERE p.fee_id = f.id;

WITH payment_balances AS (
  SELECT p.id,
    GREATEST(0, f.amount - SUM(CASE WHEN p.payment_type='REFUND' THEN -p.amount ELSE p.amount END)
      OVER (PARTITION BY p.fee_id ORDER BY p.payment_date,p.created_at,p.id)) AS balance_after
  FROM payments p
  JOIN fees f ON f.id=p.fee_id
)
UPDATE payments p
SET balance_after=payment_balances.balance_after
FROM payment_balances
WHERE payment_balances.id=p.id;

ALTER TABLE payments
  ALTER COLUMN receipt_number SET NOT NULL,
  DROP CONSTRAINT IF EXISTS payments_type_check,
  DROP CONSTRAINT IF EXISTS payments_payment_type_check,
  DROP CONSTRAINT IF EXISTS payments_refund_original_check,
  DROP CONSTRAINT IF EXISTS payments_check,
  ADD CONSTRAINT payments_type_check CHECK (payment_type IN ('PAYMENT', 'REFUND')),
  ADD CONSTRAINT payments_refund_original_check CHECK (
    (payment_type = 'PAYMENT' AND original_payment_id IS NULL)
    OR (payment_type = 'REFUND' AND original_payment_id IS NOT NULL)
  );

CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_institute_receipt
  ON payments(institute_id, receipt_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_idempotency
  ON payments(institute_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_institute_date
  ON payments(institute_id, payment_date DESC, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_original_payment
  ON payments(original_payment_id)
  WHERE original_payment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS fee_receipt_sequences (
  institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
  receipt_year INTEGER NOT NULL,
  last_number BIGINT NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  PRIMARY KEY (institute_id, receipt_year)
);

ALTER TABLE fees
  ADD COLUMN IF NOT EXISTS fee_type VARCHAR(24) NOT NULL DEFAULT 'TUITION',
  ADD COLUMN IF NOT EXISTS fee_structure_id UUID,
  ADD COLUMN IF NOT EXISTS fee_structure_assignment_id UUID,
  ADD COLUMN IF NOT EXISTS installment_number INTEGER,
  ADD COLUMN IF NOT EXISTS installment_count INTEGER,
  ADD COLUMN IF NOT EXISTS discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS scholarship_amount NUMERIC(10,2) NOT NULL DEFAULT 0;

ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_frequency_check;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_fee_frequency_check;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_type_check;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_fee_type_check;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_installment_number_check;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_adjustments_check;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_structure_fk;
ALTER TABLE fees DROP CONSTRAINT IF EXISTS fees_structure_assignment_fk;
ALTER TABLE fees
  ADD CONSTRAINT fees_frequency_check
  CHECK (fee_frequency IN ('ONE_TIME', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'CUSTOM')),
  ADD CONSTRAINT fees_type_check
  CHECK (fee_type IN ('TUITION', 'ADMISSION', 'CUSTOM')),
  ADD CONSTRAINT fees_installment_number_check
  CHECK (
    (installment_number IS NULL AND installment_count IS NULL)
    OR (installment_number > 0 AND installment_count >= installment_number)
  ),
  ADD CONSTRAINT fees_adjustments_check
  CHECK (discount_amount >= 0 AND scholarship_amount >= 0);

CREATE TABLE IF NOT EXISTS fee_structures (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
  course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
  batch_id UUID REFERENCES batches(id) ON DELETE CASCADE,
  title VARCHAR(255) NOT NULL,
  fee_type VARCHAR(24) NOT NULL DEFAULT 'TUITION'
    CHECK (fee_type IN ('TUITION', 'ADMISSION', 'CUSTOM')),
  fee_frequency VARCHAR(20) NOT NULL
    CHECK (fee_frequency IN ('ONE_TIME', 'MONTHLY', 'QUARTERLY', 'HALF_YEARLY', 'CUSTOM')),
  amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  custom_interval_months SMALLINT,
  installment_count SMALLINT NOT NULL DEFAULT 1 CHECK (installment_count > 0),
  due_day SMALLINT NOT NULL DEFAULT 1 CHECK (due_day BETWEEN 1 AND 28),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (
    (fee_frequency = 'CUSTOM' AND custom_interval_months IS NOT NULL AND custom_interval_months BETWEEN 1 AND 120)
    OR (fee_frequency <> 'CUSTOM' AND custom_interval_months IS NULL)
  ),
  CHECK (fee_frequency <> 'ONE_TIME' OR installment_count = 1),
  CHECK (course_id IS NOT NULL OR batch_id IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_fee_structures_institute_active
  ON fee_structures(institute_id, active, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_fee_structures_course_batch
  ON fee_structures(course_id, batch_id);

CREATE TABLE IF NOT EXISTS fee_structure_assignments (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
  fee_structure_id UUID NOT NULL REFERENCES fee_structures(id) ON DELETE RESTRICT,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  start_date DATE NOT NULL,
  discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
  scholarship_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (scholarship_amount >= 0),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(fee_structure_id, student_id, start_date)
);

ALTER TABLE fees
  ADD CONSTRAINT fees_structure_fk
  FOREIGN KEY (fee_structure_id) REFERENCES fee_structures(id) ON DELETE SET NULL,
  ADD CONSTRAINT fees_structure_assignment_fk
  FOREIGN KEY (fee_structure_assignment_id) REFERENCES fee_structure_assignments(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_fees_structure_installment
  ON fees(fee_structure_assignment_id, installment_number)
  WHERE fee_structure_assignment_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS student_fee_adjustments (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
  student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  fee_id UUID REFERENCES fees(id) ON DELETE SET NULL,
  adjustment_type VARCHAR(16) NOT NULL
    CHECK (adjustment_type IN ('DISCOUNT', 'SCHOLARSHIP')),
  amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  reason VARCHAR(500) NOT NULL,
  recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fee_structure_assignments_student
  ON fee_structure_assignments(institute_id, student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_student_fee_adjustments_student
  ON student_fee_adjustments(institute_id, student_id, created_at DESC);
