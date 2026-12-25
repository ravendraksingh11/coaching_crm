CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TYPE user_role AS ENUM (
    'SUPER_ADMIN',
    'INSTITUTE_ADMIN',
    'TEACHER',
    'STUDENT',
    'PARENT'
);

CREATE TYPE user_status AS ENUM (
    'ACTIVE',
    'INACTIVE',
    'BLOCKED'
);

CREATE TYPE institute_status AS ENUM (
    'TRIAL',
    'ACTIVE',
    'SUSPENDED',
    'EXPIRED'
);

CREATE TABLE institutes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name VARCHAR(255) NOT NULL,
    email VARCHAR(255),
    phone VARCHAR(20),
    address TEXT,
    city VARCHAR(100),
    state VARCHAR(100),
    status institute_status NOT NULL DEFAULT 'TRIAL',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID REFERENCES institutes(id)
        ON DELETE SET NULL,

    name VARCHAR(255) NOT NULL,
    email VARCHAR(255) NOT NULL UNIQUE,
    phone VARCHAR(20),
    password_hash TEXT NOT NULL,

    role user_role NOT NULL,
    status user_status NOT NULL DEFAULT 'ACTIVE',

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_users_institute
ON users(institute_id);

CREATE INDEX idx_users_role
ON users(role);

-- ==========================================
-- SUBSCRIPTION PLANS
-- ==========================================

CREATE TABLE subscription_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    name VARCHAR(100) NOT NULL,
    description TEXT,

    price NUMERIC(10,2) NOT NULL DEFAULT 0,
    duration_months INTEGER NOT NULL DEFAULT 1,

    student_limit INTEGER NOT NULL,
    teacher_limit INTEGER NOT NULL DEFAULT 10,

    features JSONB NOT NULL DEFAULT '{}'::jsonb,

    is_active BOOLEAN NOT NULL DEFAULT TRUE,

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- ==========================================
-- SUBSCRIPTIONS
-- ==========================================

CREATE TYPE subscription_status AS ENUM (
    'TRIAL',
    'ACTIVE',
    'EXPIRED',
    'CANCELLED'
);

CREATE TABLE subscriptions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    plan_id UUID NOT NULL
        REFERENCES subscription_plans(id),

    status subscription_status NOT NULL DEFAULT 'TRIAL',

    start_date DATE NOT NULL,
    end_date DATE NOT NULL,

    amount NUMERIC(10,2) NOT NULL DEFAULT 0,

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_subscriptions_institute
ON subscriptions(institute_id);


-- ==========================================
-- COURSES
-- ==========================================

CREATE TABLE courses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    name VARCHAR(255) NOT NULL,
    description TEXT,

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);


-- ==========================================
-- BATCHES
-- ==========================================

CREATE TABLE batches (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    course_id UUID
        REFERENCES courses(id)
        ON DELETE SET NULL,

    name VARCHAR(255) NOT NULL,

    start_date DATE,
    end_date DATE,

    start_time TIME,
    end_time TIME,

    room_number VARCHAR(50),

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_batches_institute
ON batches(institute_id);


-- ==========================================
-- STUDENTS
-- ==========================================

CREATE TABLE students (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    user_id UUID
        REFERENCES users(id)
        ON DELETE CASCADE,

    admission_number VARCHAR(100) NOT NULL,

    father_name VARCHAR(255),
    mother_name VARCHAR(255),

    date_of_birth DATE,

    fee_applicable BOOLEAN NOT NULL DEFAULT FALSE,
    fee_frequency VARCHAR(20),
    fee_amount NUMERIC(10,2),
    fee_batch_id UUID REFERENCES batches(id) ON DELETE SET NULL,
    fee_start_date DATE,

    address TEXT,
    city VARCHAR(100),
    state VARCHAR(100),

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(institute_id, admission_number),
    CHECK (
      (fee_applicable=FALSE AND fee_frequency IS NULL AND fee_amount IS NULL AND fee_batch_id IS NULL AND fee_start_date IS NULL)
      OR
      (fee_applicable=TRUE AND fee_frequency IN ('ONE_TIME','MONTHLY') AND fee_amount>0 AND fee_start_date IS NOT NULL
        AND (fee_frequency<>'MONTHLY' OR fee_batch_id IS NOT NULL))
    )
);


-- ==========================================
-- BATCH ENROLLMENT
-- ==========================================

CREATE TABLE enrollments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    student_id UUID NOT NULL
        REFERENCES students(id)
        ON DELETE CASCADE,

    batch_id UUID NOT NULL
        REFERENCES batches(id)
        ON DELETE CASCADE,

    joined_at DATE NOT NULL DEFAULT CURRENT_DATE,

    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(student_id, batch_id)
);

CREATE INDEX idx_enrollments_batch
ON enrollments(batch_id);

CREATE INDEX idx_enrollments_student
ON enrollments(student_id);

CREATE TABLE parents (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    user_id UUID NOT NULL
        REFERENCES users(id)
        ON DELETE CASCADE,

    occupation VARCHAR(255),

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(user_id)
);

CREATE TABLE parent_students (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    parent_id UUID NOT NULL
        REFERENCES parents(id)
        ON DELETE CASCADE,

    student_id UUID NOT NULL
        REFERENCES students(id)
        ON DELETE CASCADE,

    relationship VARCHAR(50) DEFAULT 'FATHER',

    UNIQUE(parent_id, student_id)
);

CREATE TABLE teachers (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    user_id UUID NOT NULL
        REFERENCES users(id)
        ON DELETE CASCADE,

    qualification VARCHAR(255),
    specialization VARCHAR(255),

    joining_date DATE,

    salary NUMERIC(10,2),

    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(user_id)
);

CREATE TYPE fee_status AS ENUM (
    'PENDING',
    'PARTIAL',
    'PAID',
    'OVERDUE'
);

CREATE TABLE fees (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    student_id UUID NOT NULL
        REFERENCES students(id)
        ON DELETE CASCADE,

    title VARCHAR(255) NOT NULL,

    amount NUMERIC(10,2) NOT NULL,

    paid_amount NUMERIC(10,2)
        NOT NULL DEFAULT 0,

    due_date DATE,

    status fee_status
        NOT NULL DEFAULT 'PENDING',

    fee_frequency VARCHAR(20) NOT NULL DEFAULT 'ONE_TIME'
        CHECK (fee_frequency IN ('ONE_TIME','MONTHLY','QUARTERLY','HALF_YEARLY','CUSTOM')),
    billing_period_start DATE,
    billing_period_end DATE,
    fee_type VARCHAR(24) NOT NULL DEFAULT 'TUITION'
        CHECK (fee_type IN ('TUITION','ADMISSION','CUSTOM')),
    fee_structure_id UUID,
    fee_structure_assignment_id UUID,
    installment_number INTEGER,
    installment_count INTEGER,
    discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    scholarship_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (scholarship_amount >= 0),

    created_at TIMESTAMP
        NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE fees ADD CONSTRAINT fees_installment_number_check CHECK (
    (installment_number IS NULL AND installment_count IS NULL)
    OR (installment_number > 0 AND installment_count >= installment_number)
);

CREATE UNIQUE INDEX uq_fees_student_monthly_period
ON fees(student_id,billing_period_start) WHERE fee_frequency='MONTHLY';
CREATE INDEX idx_fees_institute_frequency_status
ON fees(institute_id,fee_frequency,status,due_date);

CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    fee_id UUID
        REFERENCES fees(id)
        ON DELETE SET NULL,

    student_id UUID NOT NULL
        REFERENCES students(id)
        ON DELETE CASCADE,

    student_user_id UUID NOT NULL
        REFERENCES users(id),

    amount NUMERIC(10,2) NOT NULL,

    payment_method VARCHAR(50)
        DEFAULT 'CASH',

    transaction_id VARCHAR(255),

    payment_date DATE
        NOT NULL DEFAULT CURRENT_DATE,

    receipt_number VARCHAR(80) NOT NULL,
    payment_type VARCHAR(16) NOT NULL DEFAULT 'PAYMENT',
    original_payment_id UUID REFERENCES payments(id) ON DELETE RESTRICT,
    recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    remarks TEXT,
    idempotency_key VARCHAR(100),
    fee_title_snapshot VARCHAR(255),
    fee_frequency_snapshot VARCHAR(20),
    billing_period_start_snapshot DATE,
    billing_period_end_snapshot DATE,
    balance_after NUMERIC(10,2),

    created_at TIMESTAMP
        NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT payments_type_check CHECK (payment_type IN ('PAYMENT','REFUND')),
    CONSTRAINT payments_refund_original_check CHECK (
        (payment_type='PAYMENT' AND original_payment_id IS NULL)
        OR (payment_type='REFUND' AND original_payment_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX uq_payments_institute_receipt ON payments(institute_id,receipt_number);
CREATE UNIQUE INDEX uq_payments_idempotency ON payments(institute_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_payments_institute_date ON payments(institute_id,payment_date DESC,created_at DESC);
CREATE INDEX idx_payments_original_payment ON payments(original_payment_id) WHERE original_payment_id IS NOT NULL;

CREATE TABLE fee_receipt_sequences (
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    receipt_year INTEGER NOT NULL,
    last_number BIGINT NOT NULL DEFAULT 0 CHECK (last_number >= 0),
    PRIMARY KEY (institute_id,receipt_year)
);

CREATE TABLE fee_structures (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
    batch_id UUID REFERENCES batches(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    fee_type VARCHAR(24) NOT NULL DEFAULT 'TUITION'
        CHECK (fee_type IN ('TUITION','ADMISSION','CUSTOM')),
    fee_frequency VARCHAR(20) NOT NULL
        CHECK (fee_frequency IN ('ONE_TIME','MONTHLY','QUARTERLY','HALF_YEARLY','CUSTOM')),
    amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    custom_interval_months SMALLINT,
    installment_count SMALLINT NOT NULL DEFAULT 1 CHECK (installment_count > 0),
    due_day SMALLINT NOT NULL DEFAULT 1 CHECK (due_day BETWEEN 1 AND 28),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (
        (fee_frequency='CUSTOM' AND custom_interval_months IS NOT NULL AND custom_interval_months BETWEEN 1 AND 120)
        OR (fee_frequency<>'CUSTOM' AND custom_interval_months IS NULL)
    ),
    CHECK (fee_frequency<>'ONE_TIME' OR installment_count=1),
    CHECK (course_id IS NOT NULL OR batch_id IS NOT NULL)
);

CREATE INDEX idx_fee_structures_institute_active ON fee_structures(institute_id,active,created_at DESC);
CREATE INDEX idx_fee_structures_course_batch ON fee_structures(course_id,batch_id);

CREATE TABLE fee_structure_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    fee_structure_id UUID NOT NULL REFERENCES fee_structures(id) ON DELETE RESTRICT,
    student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    start_date DATE NOT NULL,
    discount_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
    scholarship_amount NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (scholarship_amount >= 0),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(fee_structure_id,student_id,start_date)
);

ALTER TABLE fees
    ADD CONSTRAINT fees_structure_fk FOREIGN KEY (fee_structure_id) REFERENCES fee_structures(id) ON DELETE SET NULL,
    ADD CONSTRAINT fees_structure_assignment_fk FOREIGN KEY (fee_structure_assignment_id) REFERENCES fee_structure_assignments(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX uq_fees_structure_installment ON fees(fee_structure_assignment_id,installment_number)
    WHERE fee_structure_assignment_id IS NOT NULL;

CREATE TABLE student_fee_adjustments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    fee_id UUID REFERENCES fees(id) ON DELETE SET NULL,
    adjustment_type VARCHAR(16) NOT NULL CHECK (adjustment_type IN ('DISCOUNT','SCHOLARSHIP')),
    amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    reason VARCHAR(500) NOT NULL,
    recorded_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_fee_structure_assignments_student ON fee_structure_assignments(institute_id,student_id,created_at DESC);
CREATE INDEX idx_student_fee_adjustments_student ON student_fee_adjustments(institute_id,student_id,created_at DESC);

CREATE TABLE student_fee_payment_submissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    fee_id UUID NOT NULL REFERENCES fees(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    student_user_id UUID NOT NULL REFERENCES users(id),
    amount NUMERIC(10,2) NOT NULL CHECK (amount > 0),
    payment_method VARCHAR(50) NOT NULL DEFAULT 'UPI',
    transaction_id VARCHAR(255),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED')),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    reviewed_at TIMESTAMP,
    reviewed_by UUID REFERENCES users(id)
);

CREATE INDEX idx_student_fee_submissions_institute_status
ON student_fee_payment_submissions(institute_id,status,created_at);

CREATE TYPE attendance_status AS ENUM (
    'PRESENT',
    'ABSENT',
    'LATE'
);

CREATE TABLE attendance (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    student_id UUID NOT NULL
        REFERENCES students(id)
        ON DELETE CASCADE,

    batch_id UUID NOT NULL
        REFERENCES batches(id)
        ON DELETE CASCADE,

    date DATE NOT NULL,

    status attendance_status NOT NULL,

    marked_by UUID
        REFERENCES users(id),

    created_at TIMESTAMP
        NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(student_id, batch_id, date)
);

CREATE INDEX idx_attendance_institute
ON attendance(institute_id);

CREATE TABLE attendance_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    batch_id UUID NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
    teacher_id UUID REFERENCES users(id) ON DELETE SET NULL,
    session_date DATE NOT NULL,
    start_time TIME,
    end_time TIME,
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'COMPLETED', 'CANCELLED')),
    remarks TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX uq_attendance_sessions_batch_date_start
ON attendance_sessions(batch_id, session_date, (COALESCE(start_time, TIME '00:00')));
CREATE INDEX idx_attendance_sessions_institute_date
ON attendance_sessions(institute_id, session_date DESC);

CREATE TABLE attendance_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    attendance_session_id UUID NOT NULL REFERENCES attendance_sessions(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    status VARCHAR(20) NOT NULL DEFAULT 'ABSENT'
        CHECK (status IN ('PRESENT', 'ABSENT', 'LATE', 'LEAVE')),
    marked_at TIMESTAMP,
    marked_by UUID REFERENCES users(id) ON DELETE SET NULL,
    remarks TEXT,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(attendance_session_id, student_id)
);
CREATE INDEX idx_attendance_records_student ON attendance_records(student_id);

CREATE TABLE attendance_audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    attendance_record_id UUID NOT NULL REFERENCES attendance_records(id) ON DELETE CASCADE,
    old_status VARCHAR(20) NOT NULL,
    new_status VARCHAR(20) NOT NULL,
    changed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    reason TEXT,
    changed_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE tests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    course_id UUID
        REFERENCES courses(id)
        ON DELETE SET NULL,

    batch_id UUID
        REFERENCES batches(id)
        ON DELETE SET NULL,

    title VARCHAR(255) NOT NULL,

    description TEXT,

    total_marks INTEGER NOT NULL,

    duration_minutes INTEGER,

    screen_recording BOOLEAN NOT NULL DEFAULT FALSE,
    auto_submit_on_leave BOOLEAN NOT NULL DEFAULT FALSE,

    test_date DATE,

    result_declaration_date DATE,

    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('DRAFT', 'ACTIVE', 'INACTIVE')),

    created_by UUID
        REFERENCES users(id),

    created_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_tests_course ON tests(course_id);

-- A test can be assigned to a batch, an individual student, or both.
CREATE TABLE test_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    test_id UUID NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    batch_id UUID REFERENCES batches(id) ON DELETE CASCADE,
    student_id UUID REFERENCES students(id) ON DELETE CASCADE,
    due_date TIMESTAMP,
    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'INACTIVE')),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (batch_id IS NOT NULL OR student_id IS NOT NULL),
    UNIQUE(test_id, batch_id, student_id)
);

CREATE INDEX idx_test_assignments_student ON test_assignments(student_id);
CREATE INDEX idx_test_assignments_batch ON test_assignments(batch_id);

CREATE TABLE push_devices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL UNIQUE,
    platform VARCHAR(20),
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_push_devices_user ON push_devices(user_id);

CREATE TABLE test_submissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    test_id UUID NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    answers JSONB NOT NULL DEFAULT '{}'::jsonb,
    submitted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(test_id, student_id)
);

CREATE TABLE test_attempts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    test_id UUID NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
    student_id UUID NOT NULL REFERENCES students(id) ON DELETE CASCADE,
    started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    submitted_at TIMESTAMP,
    UNIQUE(test_id, student_id)
);

CREATE TABLE questions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    test_id UUID NOT NULL
        REFERENCES tests(id)
        ON DELETE CASCADE,

    question TEXT NOT NULL,

    option_a TEXT,
    option_b TEXT,
    option_c TEXT,
    option_d TEXT,

    correct_option VARCHAR(1),

    marks INTEGER DEFAULT 1,

    content_type VARCHAR(16) NOT NULL DEFAULT 'QUESTION'
        CHECK (content_type IN ('QUESTION', 'PARAGRAPH')),

    sort_order INTEGER NOT NULL DEFAULT 0,

    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

    created_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE question_bank_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    institute_id UUID NOT NULL REFERENCES institutes(id) ON DELETE CASCADE,
    course_id UUID REFERENCES courses(id) ON DELETE SET NULL,
    board_name VARCHAR(255),
    class_level VARCHAR(120),
    subject_name VARCHAR(255),
    question TEXT NOT NULL,
    question_type VARCHAR(24) NOT NULL
        CHECK (question_type IN ('MCQ', 'SHORT_ANSWER', 'LONG_ANSWER', 'TRUE_FALSE', 'OTHER')),
    option_a TEXT,
    option_b TEXT,
    option_c TEXT,
    option_d TEXT,
    correct_answer TEXT,
    marks NUMERIC(8,2) NOT NULL CHECK (marks > 0),
    section_title TEXT,
    internal_choices JSONB NOT NULL DEFAULT '[]'::jsonb,
    source_page INTEGER CHECK (source_page IS NULL OR source_page > 0),
    extraction_confidence NUMERIC(4,3)
        CHECK (extraction_confidence IS NULL OR extraction_confidence BETWEEN 0 AND 1),
    review_warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_question_bank_items_institute_course
    ON question_bank_items (institute_id, course_id, created_at DESC);

CREATE TABLE test_results (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    test_id UUID NOT NULL
        REFERENCES tests(id)
        ON DELETE CASCADE,

    student_id UUID NOT NULL
        REFERENCES students(id)
        ON DELETE CASCADE,

    marks_obtained NUMERIC(10,2) NOT NULL,

    percentage NUMERIC(5,2),

    rank INTEGER,

    submitted_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP,

    UNIQUE(test_id, student_id)
);

CREATE TABLE materials (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    batch_id UUID
        REFERENCES batches(id)
        ON DELETE SET NULL,

    title VARCHAR(255) NOT NULL,

    description TEXT,

    file_url TEXT,

    material_type VARCHAR(50),

    uploaded_by UUID
        REFERENCES users(id),

    created_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP
);

CREATE TYPE notification_type AS ENUM (
    'GENERAL',
    'FEE',
    'TEST',
    'RESULT',
    'ATTENDANCE',
    'BATCH'
);

CREATE TABLE notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    title VARCHAR(255) NOT NULL,

    message TEXT NOT NULL,

    type notification_type
        DEFAULT 'GENERAL',

    created_by UUID
        REFERENCES users(id),

    recipient_user_id UUID
        REFERENCES users(id)
        ON DELETE CASCADE,

    created_at TIMESTAMP
        DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS plans (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    name VARCHAR(100) NOT NULL,
    description TEXT,

    price NUMERIC(10,2) NOT NULL DEFAULT 0,
    duration_months INTEGER NOT NULL DEFAULT 1,

    max_students INTEGER,
    max_teachers INTEGER,
    max_batches INTEGER,

    status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'INACTIVE')),

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS institute_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    institute_id UUID NOT NULL
        REFERENCES institutes(id)
        ON DELETE CASCADE,

    plan_id UUID NOT NULL
        REFERENCES plans(id),

    start_date DATE NOT NULL,
    end_date DATE NOT NULL,

    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (
            status IN (
                'PENDING',
                'ACTIVE',
                'EXPIRED',
                'CANCELLED'
            )
        ),

    payment_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (
            payment_status IN (
                'PENDING',
                'PAID',
                'FAILED',
                'REFUNDED'
            )
        ),

    amount NUMERIC(10,2) NOT NULL DEFAULT 0,

    activated_by VARCHAR(20)
        CHECK (
            activated_by IN (
                'SUPER_ADMIN',
                'INSTITUTE'
            )
        ),

    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE product_enquiries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    full_name VARCHAR(120) NOT NULL,
    mobile VARCHAR(20) NOT NULL,
    email VARCHAR(254) NOT NULL,
    enquiry TEXT NOT NULL,
    contacted BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_product_enquiries_created_at
ON product_enquiries(created_at DESC);
