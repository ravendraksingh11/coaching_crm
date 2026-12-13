ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS content_type VARCHAR(16) NOT NULL DEFAULT 'QUESTION'
  CHECK (content_type IN ('QUESTION', 'PARAGRAPH'));

ALTER TABLE questions
  ADD COLUMN IF NOT EXISTS sort_order INTEGER NOT NULL DEFAULT 0;

WITH ordered_questions AS (
  SELECT id, (ROW_NUMBER() OVER (PARTITION BY test_id ORDER BY created_at, id) - 1)::integer AS sort_order
  FROM questions
)
UPDATE questions q
SET sort_order = ordered_questions.sort_order
FROM ordered_questions
WHERE q.id = ordered_questions.id;
