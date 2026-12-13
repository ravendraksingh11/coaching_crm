ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS question_bank_items (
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

CREATE INDEX IF NOT EXISTS idx_question_bank_items_institute_course
  ON question_bank_items (institute_id, course_id, created_at DESC);
