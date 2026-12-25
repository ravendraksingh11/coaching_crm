const pool = require("../../database/connection");
const WordExtractor = require("word-extractor");
const { sendTestAssigned } = require("../services/pushNotifications.service");

async function notifyTestAssigned(assignment) {
  try {
    await sendTestAssigned(pool, assignment);
  } catch (error) {
    console.error("Test assignment push notification failed:", error);
  }
}

const QUESTION_TYPES = new Set([
  "MCQ",
  "SHORT_ANSWER",
  "LONG_ANSWER",
  "TRUE_FALSE",
  "OTHER",
]);

// Keep question layout markup as text so every client can render the same content safely.
function normalizeQuestionContent(value) {
  return typeof value === "string" ? value.replace(/\r\n?/g, "\n") : "";
}

function contentTypeOf(block) {
  const contentType = block.contentType || block.content_type || "QUESTION";
  if (contentType !== "QUESTION" && contentType !== "PARAGRAPH") {
    throw new Error("Each test item must be a question or paragraph");
  }
  return contentType;
}

function validateTestBlocks(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) {
    throw new Error("Add at least one question");
  }

  let questionCount = 0;
  for (const block of blocks) {
    const contentType = contentTypeOf(block);
    if (!normalizeQuestionContent(block.question).trim()) {
      throw new Error("Each question or paragraph must have content");
    }
    if (contentType === "QUESTION") {
      questionCount += 1;
      const options = [
        block.optionA ?? block.option_a,
        block.optionB ?? block.option_b,
        block.optionC ?? block.option_c,
        block.optionD ?? block.option_d,
      ];
      if (
        options.some((option) => typeof option !== "string" || !option.trim()) ||
        !["A", "B", "C", "D"].includes(
          block.correctOption || block.correct_option,
        )
      ) {
        throw new Error("Each question requires four options and a correct answer");
      }
      if (!Number.isInteger(Number(block.marks)) || Number(block.marks) < 1) {
        throw new Error("Each question requires positive whole-number marks");
      }
    }
  }
  if (!questionCount) throw new Error("Add at least one question");
}

async function insertTestBlock(client, testId, block, position) {
  const contentType = contentTypeOf(block);
  const isQuestion = contentType === "QUESTION";
  return client.query(
    `INSERT INTO questions (test_id,question,option_a,option_b,option_c,option_d,correct_option,marks,content_type,sort_order,metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      testId,
      normalizeQuestionContent(block.question),
      isQuestion ? block.optionA ?? block.option_a : null,
      isQuestion ? block.optionB ?? block.option_b : null,
      isQuestion ? block.optionC ?? block.option_c : null,
      isQuestion ? block.optionD ?? block.option_d : null,
      isQuestion ? block.correctOption || block.correct_option : null,
      isQuestion ? Number(block.marks) || 1 : 0,
      contentType,
      position,
      block.metadata && typeof block.metadata === "object" && !Array.isArray(block.metadata)
        ? block.metadata
        : {},
    ],
  );
}

async function saveInstituteTestDraft(req, res) {
  const {
    title,
    description,
    totalMarks,
    durationMinutes,
    testDate,
    dueDate,
    resultDeclarationDate,
    questions = [],
    courseId,
    batchId,
    studentId,
    autoSubmitOnLeave = false,
  } = req.body;

  if (!Array.isArray(questions)) {
    return res.status(400).json({ success: false, message: "Questions must be an array" });
  }
  try {
    questions.forEach((block) => {
      if (!block || typeof block !== "object") {
        throw new Error("Each test item must be an object");
      }
      contentTypeOf(block);
    });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }

  const parsedTotalMarks = Number(totalMarks);
  const parsedDuration = Number(durationMinutes);
  const draftTitle = String(title || "").trim() || "Untitled draft";
  const draftTotalMarks =
    Number.isInteger(parsedTotalMarks) && parsedTotalMarks >= 0 ? parsedTotalMarks : 0;
  const draftDuration =
    Number.isInteger(parsedDuration) && parsedDuration > 0 ? parsedDuration : null;
  const draftId = req.params.id;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    if (draftId) {
      const existing = await client.query(
        "SELECT id,status FROM tests WHERE id=$1 AND institute_id=$2 FOR UPDATE",
        [draftId, req.user.instituteId],
      );
      if (!existing.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, message: "Draft not found" });
      }
      if (existing.rows[0].status !== "DRAFT") {
        await client.query("ROLLBACK");
        return res.status(409).json({ success: false, message: "Only drafts can be saved here" });
      }
    }

    if (courseId) {
      const valid = await client.query(
        "SELECT 1 FROM courses WHERE id=$1 AND institute_id=$2",
        [courseId, req.user.instituteId],
      );
      if (!valid.rowCount) throw new Error("Invalid course");
    }
    if (batchId) {
      const valid = await client.query(
        "SELECT 1 FROM batches WHERE id=$1 AND institute_id=$2",
        [batchId, req.user.instituteId],
      );
      if (!valid.rowCount) throw new Error("Invalid batch");
    }
    if (studentId) {
      const valid = await client.query(
        "SELECT 1 FROM students WHERE id=$1 AND institute_id=$2",
        [studentId, req.user.instituteId],
      );
      if (!valid.rowCount) throw new Error("Invalid student");
    }

    const values = [
      req.user.instituteId,
      courseId || null,
      draftTitle,
      description || null,
      draftTotalMarks,
      draftDuration,
      testDate || null,
      resultDeclarationDate || null,
      req.user.userId,
      autoSubmitOnLeave === true,
    ];
    let test;
    if (draftId) {
      test = await client.query(
        `UPDATE tests SET course_id=$2,title=$3,description=$4,total_marks=$5,duration_minutes=$6,test_date=$7,result_declaration_date=$8,screen_recording=FALSE,auto_submit_on_leave=$9 WHERE institute_id=$1 AND id=$10 RETURNING *`,
        [
          req.user.instituteId,
          courseId || null,
          draftTitle,
          description || null,
          draftTotalMarks,
          draftDuration,
          testDate || null,
          resultDeclarationDate || null,
          autoSubmitOnLeave === true,
          draftId,
        ],
      );
      await client.query("DELETE FROM questions WHERE test_id=$1", [draftId]);
      await client.query("DELETE FROM test_assignments WHERE test_id=$1", [draftId]);
      test = { rows: [test.rows[0]] };
    } else {
      test = await client.query(
        `INSERT INTO tests (institute_id,course_id,title,description,total_marks,duration_minutes,test_date,result_declaration_date,created_by,screen_recording,auto_submit_on_leave,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,FALSE,$10,'DRAFT') RETURNING *`,
        [...values.slice(0, 9), autoSubmitOnLeave === true],
      );
    }

    for (const [position, block] of questions.entries()) {
      await insertTestBlock(client, test.rows[0].id, block, position);
    }
    if (batchId || studentId) {
      await client.query(
        `INSERT INTO test_assignments (test_id,institute_id,batch_id,student_id,due_date,status) VALUES ($1,$2,$3,$4,$5,'INACTIVE')`,
        [
          test.rows[0].id,
          req.user.instituteId,
          batchId || null,
          studentId || null,
          dueDate || null,
        ],
      );
    }

    await client.query("COMMIT");
    return res
      .status(draftId ? 200 : 201)
      .json({ success: true, data: test.rows[0] });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Save institute test draft error:", error);
    return res
      .status(error.message.startsWith("Invalid") ? 400 : 500)
      .json({ success: false, message: error.message || "Could not save test draft" });
  } finally {
    client.release();
  }
}

async function createTest(req, res) {
  const {
    title,
    description,
    totalMarks,
    durationMinutes,
    testDate,
    questions = [],
    courseId,
    batchId,
    studentId,
    dueDate,
    resultDeclarationDate,
    screenRecording = false,
    autoSubmitOnLeave = false,
  } = req.body;
  if (
    !title ||
    !Number.isInteger(Number(totalMarks)) ||
    !Number.isInteger(Number(durationMinutes)) ||
    Number(durationMinutes) < 1
  )
    return res
      .status(400)
      .json({
        success: false,
        message: "Title, totalMarks, and a positive duration are required",
      });
  try {
    validateTestBlocks(questions);
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (courseId) {
      const course = await client.query(
        "SELECT id FROM courses WHERE id=$1 AND institute_id=$2",
        [courseId, req.user.instituteId],
      );
      if (!course.rowCount) throw new Error("Invalid course");
    }
    if (batchId) {
      const r = await client.query(
        "SELECT id FROM batches WHERE id=$1 AND institute_id=$2",
        [batchId, req.user.instituteId],
      );
      if (!r.rowCount) throw new Error("Invalid batch");
    }
    if (studentId) {
      const r = await client.query(
        "SELECT id FROM students WHERE id=$1 AND institute_id=$2",
        [studentId, req.user.instituteId],
      );
      if (!r.rowCount) throw new Error("Invalid student");
    }
    if (!batchId && !studentId) throw new Error("Assign a batch or student");
    const test = await client.query(
      `INSERT INTO tests (institute_id,course_id,title,description,total_marks,duration_minutes,test_date,result_declaration_date,created_by,screen_recording,auto_submit_on_leave) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [
        req.user.instituteId,
        courseId || null,
        title,
        description || null,
        totalMarks,
        durationMinutes || null,
        testDate || null,
        resultDeclarationDate || null,
        req.user.userId,
        screenRecording === true,
        autoSubmitOnLeave === true,
      ],
    );
    for (const [position, block] of questions.entries()) {
      await insertTestBlock(client, test.rows[0].id, block, position);
    }
    await client.query(
      `INSERT INTO test_assignments (test_id,institute_id,batch_id,student_id,due_date) VALUES ($1,$2,$3,$4,$5)`,
      [
        test.rows[0].id,
        req.user.instituteId,
        batchId || null,
        studentId || null,
        dueDate || null,
      ],
    );
    await client.query("COMMIT");
    await notifyTestAssigned({
      instituteId: req.user.instituteId,
      testId: test.rows[0].id,
      title,
      batchId,
      studentId,
    });
    return res.status(201).json({ success: true, data: test.rows[0] });
  } catch (e) {
    await client.query("ROLLBACK");
    return res
      .status(
        e.message.startsWith("Invalid") ||
          e.message.startsWith("Assign") ||
          e.message.startsWith("Each")
          ? 400
          : 500,
      )
      .json({ success: false, message: e.message || "Failed to create test" });
  } finally {
    client.release();
  }
}

async function listInstituteTests(req, res) {
  try {
    const result = await pool.query(
      `SELECT t.id,t.course_id,t.title,t.description,t.total_marks,t.duration_minutes,t.test_date,t.result_declaration_date,t.status,t.screen_recording,t.auto_submit_on_leave,t.created_at,
        COALESCE(json_agg(DISTINCT jsonb_build_object('batchId',a.batch_id,'studentId',a.student_id,'dueDate',a.due_date)) FILTER (WHERE a.id IS NOT NULL),'[]') AS assignments,
        COUNT(DISTINCT q.id) FILTER (WHERE q.content_type='QUESTION')::int AS question_count,
        COUNT(DISTINCT sub.id)::int AS submission_count,
        COUNT(DISTINCT ta.id)::int AS attempt_count
       FROM tests t
       LEFT JOIN test_assignments a ON a.test_id=t.id
       LEFT JOIN questions q ON q.test_id=t.id
         AND q.content_type='QUESTION'
       LEFT JOIN test_submissions sub ON sub.test_id=t.id
       LEFT JOIN test_attempts ta ON ta.test_id=t.id
       WHERE t.institute_id=$1
       GROUP BY t.id ORDER BY t.created_at DESC`,
      [req.user.instituteId],
    );
    return res.json({ success: true, data: result.rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not fetch institute tests" });
  }
}

async function getInstituteTest(req, res) {
  try {
    const test = await pool.query(
      `SELECT t.*,
        COALESCE(json_agg(DISTINCT jsonb_build_object('batchId',a.batch_id,'studentId',a.student_id,'dueDate',a.due_date)) FILTER (WHERE a.id IS NOT NULL),'[]') AS assignments
       FROM tests t LEFT JOIN test_assignments a ON a.test_id=t.id
       WHERE t.id=$1 AND t.institute_id=$2 GROUP BY t.id`,
      [req.params.id, req.user.instituteId],
    );
    if (!test.rowCount) return res.status(404).json({ success: false, message: "Test not found" });
    const questions = await pool.query(
      "SELECT id,question,option_a,option_b,option_c,option_d,correct_option,marks,content_type,metadata FROM questions WHERE test_id=$1 ORDER BY sort_order,created_at,id",
      [req.params.id],
    );
    return res.json({ success: true, data: { ...test.rows[0], questions: questions.rows } });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not fetch test" });
  }
}

async function listInstituteQuestionBank(req, res) {
  const search = String(req.query.search || "").trim().slice(0, 120);
  const searchPattern = search ? `%${search}%` : null;
  const courseId = req.query.courseId || null;
  try {
    const result = await pool.query(
      `WITH institute_questions AS (
         SELECT q.id,q.question,q.option_a,q.option_b,q.option_c,q.option_d,q.correct_option,
           q.marks,t.course_id,c.name AS course_name,t.title AS source_test_title,
           q.metadata,q.created_at,'TEST'::text AS source_type,
           'MCQ'::text AS question_type,
           NULL::text AS board_name,NULL::text AS class_level,NULL::text AS subject_name,
           q.metadata->>'sectionTitle' AS section_title,NULL::integer AS source_page,
           COALESCE(q.metadata->'internalChoices','[]'::jsonb) AS internal_choices
         FROM questions q
         JOIN tests t ON t.id=q.test_id
         LEFT JOIN courses c ON c.id=t.course_id
         WHERE t.institute_id=$1 AND t.status <> 'DRAFT' AND q.content_type='QUESTION'
         UNION ALL
         SELECT qb.id,qb.question,qb.option_a,qb.option_b,qb.option_c,qb.option_d,
           CASE WHEN qb.correct_answer IN ('A','B','C','D') THEN qb.correct_answer END AS correct_option,
           qb.marks,qb.course_id,c.name AS course_name,'Imported question'::text AS source_test_title,
           qb.metadata,qb.created_at,'QUESTION_BANK'::text AS source_type,
             qb.question_type,
             qb.board_name,qb.class_level,qb.subject_name,qb.section_title,qb.source_page,
             qb.internal_choices
         FROM question_bank_items qb
         LEFT JOIN courses c ON c.id=qb.course_id
           WHERE qb.institute_id=$1
       )
       SELECT *
       FROM institute_questions
         WHERE (
           source_type='QUESTION_BANK'
           OR (
             option_a IS NOT NULL AND option_b IS NOT NULL
             AND option_c IS NOT NULL AND option_d IS NOT NULL
             AND correct_option IN ('A','B','C','D')
           )
         )
         AND ($2::text IS NULL OR regexp_replace(question,'<[^>]*>',' ','g') ILIKE $2 OR source_test_title ILIKE $2)
         AND ($3::uuid IS NULL OR course_id=$3)
       ORDER BY created_at DESC,id
       LIMIT 50`,
      [req.user.instituteId, searchPattern, courseId],
    );
    return res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Fetch institute question bank error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch institute questions" });
  }
}

function normalizeQuestionForDuplicate(value) {
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

async function findExistingQuestionDuplicates(client, instituteId, questions) {
  const normalized = [...new Set(questions.map((question) => normalizeQuestionForDuplicate(question)))];
  if (!normalized.length) return new Set();
  const result = await client.query(
    `SELECT existing.question
     FROM (
       SELECT question FROM question_bank_items WHERE institute_id=$1
       UNION ALL
       SELECT q.question FROM questions q
       JOIN tests t ON t.id=q.test_id
       WHERE t.institute_id=$1 AND q.content_type='QUESTION'
     ) existing
     WHERE lower(btrim(regexp_replace(
       regexp_replace(existing.question,'<[^>]*>',' ','g'),
       '[[:space:]]+',' ','g'
     ))) = ANY($2::text[])`,
    [instituteId, normalized],
  );
  return new Set(result.rows.map((row) => normalizeQuestionForDuplicate(row.question)));
}

async function checkQuestionImportDuplicates(req, res) {
  const texts = req.body?.questions;
  if (!Array.isArray(texts) || texts.length > 200 || texts.some(
    (text) => typeof text !== "string" || !text.trim() || text.length > 10000,
  )) {
    return res.status(400).json({ success: false, message: "Provide up to 200 valid question texts" });
  }
  try {
    const duplicates = await findExistingQuestionDuplicates(
      pool,
      req.user.instituteId,
      texts,
    );
    return res.json({
      success: true,
      data: texts.map((text) => duplicates.has(normalizeQuestionForDuplicate(text))),
    });
  } catch (error) {
    console.error("Check question import duplicates error:", error);
    return res.status(500).json({ success: false, message: "Could not check for duplicate questions" });
  }
}

async function importApprovedQuestionBankItems(req, res) {
  const {
    questions,
    courseId,
    boardName,
    classLevel,
    subjectName,
    skipDuplicates = true,
  } = req.body || {};
  if (!Array.isArray(questions) || !questions.length || questions.length > 200) {
    return res.status(400).json({ success: false, message: "Select between 1 and 200 approved questions" });
  }
  for (const item of questions) {
    if (
      !item ||
      item.approved !== true ||
      !normalizeQuestionContent(item.question).trim() ||
      normalizeQuestionContent(item.question).length > 10000 ||
      !QUESTION_TYPES.has(item.questionType) ||
      !Number.isFinite(Number(item.marks)) ||
      Number(item.marks) <= 0 ||
      Number(item.marks) > 10000
    ) {
      return res.status(400).json({ success: false, message: "Every imported item must be approved and have valid question text, type, and positive marks" });
    }
    if (
      item.questionType === "MCQ" &&
      [item.optionA, item.optionB, item.optionC, item.optionD].some(
        (option) => typeof option !== "string" || !option.trim() || option.length > 5000,
      )
    ) {
      return res.status(400).json({ success: false, message: "MCQ items require four valid options" });
    }
    if (item.sourcePage != null && (!Number.isInteger(Number(item.sourcePage)) || Number(item.sourcePage) < 1)) {
      return res.status(400).json({ success: false, message: "Question page references must be positive integers" });
    }
    if (
      (item.correctAnswer != null && (typeof item.correctAnswer !== "string" || item.correctAnswer.length > 10000)) ||
      (item.section != null && (typeof item.section !== "string" || item.section.length > 1000)) ||
      (item.confidence != null && (!Number.isFinite(Number(item.confidence)) || Number(item.confidence) < 0 || Number(item.confidence) > 1)) ||
      (item.internalChoices != null && (!Array.isArray(item.internalChoices) || item.internalChoices.length > 20 || item.internalChoices.some((choice) => typeof choice !== "string" || choice.length > 10000))) ||
      (item.warnings != null && (!Array.isArray(item.warnings) || item.warnings.length > 20 || item.warnings.some((warning) => typeof warning !== "string" || warning.length > 500)))
    ) {
      return res.status(400).json({ success: false, message: "Question metadata contains invalid values" });
    }
  }
  if (
    (courseId && (typeof courseId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(courseId))) ||
    (boardName != null && (typeof boardName !== "string" || boardName.length > 255)) ||
    (classLevel != null && (typeof classLevel !== "string" || classLevel.length > 120)) ||
    (subjectName != null && (typeof subjectName !== "string" || subjectName.length > 255)) ||
    typeof skipDuplicates !== "boolean"
  ) {
    return res.status(400).json({ success: false, message: "Invalid Question Bank details" });
  }
  if (!courseId || !boardName?.trim() || !classLevel?.trim() || !subjectName?.trim()) {
    return res.status(400).json({ success: false, message: "Course, board, class, and subject are required for Question Bank imports" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (courseId) {
      const course = await client.query(
        "SELECT id FROM courses WHERE id=$1 AND institute_id=$2",
        [courseId, req.user.instituteId],
      );
      if (!course.rowCount) throw new Error("Invalid course");
    }

    const duplicates = skipDuplicates === true
      ? await findExistingQuestionDuplicates(client, req.user.instituteId, questions.map((item) => item.question))
      : new Set();
    const seen = new Set();
    let importedCount = 0;
    let skippedDuplicates = 0;
    for (const item of questions) {
      const normalized = normalizeQuestionForDuplicate(item.question);
      if (skipDuplicates === true && (duplicates.has(normalized) || seen.has(normalized))) {
        skippedDuplicates += 1;
        continue;
      }
      seen.add(normalized);
      const metadata = item.metadata && typeof item.metadata === "object" && !Array.isArray(item.metadata)
        ? item.metadata
        : {};
      await client.query(
        `INSERT INTO question_bank_items (
          institute_id,course_id,board_name,class_level,subject_name,question,question_type,
          option_a,option_b,option_c,option_d,correct_answer,marks,section_title,
          internal_choices,source_page,extraction_confidence,review_warnings,metadata,created_by
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18::jsonb,$19::jsonb,$20
        )`,
        [
          req.user.instituteId,
          courseId || null,
          String(boardName || "").trim() || null,
          String(classLevel || "").trim() || null,
          String(subjectName || "").trim() || null,
          normalizeQuestionContent(item.question).trim(),
          item.questionType,
          item.questionType === "MCQ" ? item.optionA.trim() : null,
          item.questionType === "MCQ" ? item.optionB.trim() : null,
          item.questionType === "MCQ" ? item.optionC.trim() : null,
          item.questionType === "MCQ" ? item.optionD.trim() : null,
          String(item.correctAnswer || "").trim() || null,
          Number(item.marks),
          String(item.section || "").trim() || null,
          JSON.stringify(Array.isArray(item.internalChoices) ? item.internalChoices : []),
          item.sourcePage == null ? null : Number(item.sourcePage),
          item.confidence == null ? null : Number(item.confidence),
          JSON.stringify(Array.isArray(item.warnings) ? item.warnings : []),
          JSON.stringify(metadata),
          req.user.userId,
        ],
      );
      importedCount += 1;
    }
    await client.query("COMMIT");
    return res.status(201).json({
      success: true,
      data: { importedCount, skippedDuplicates },
    });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Import approved question bank items error:", error);
    const status = error.message.startsWith("Invalid") ? 400 : 500;
    return res.status(status).json({
      success: false,
      message: error.message || "Could not import approved questions",
    });
  } finally {
    client.release();
  }
}

async function extractLegacyDoc(req, res) {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ success: false, message: "Select a .doc file" });
  }
  const legacyWordSignature = Buffer.from("D0CF11E0A1B11AE1", "hex");
  if (!req.file.buffer.subarray(0, legacyWordSignature.length).equals(legacyWordSignature)) {
    req.file.buffer.fill(0);
    return res.status(400).json({ success: false, message: "The selected file is not a valid legacy Word document" });
  }
  try {
    const document = await new WordExtractor().extract(req.file.buffer);
    const text = document.getBody().trim();
    if (!text) {
      return res.status(422).json({ success: false, message: "No selectable text was found in the .doc file" });
    }
    return res.json({ success: true, data: { text } });
  } catch (error) {
    console.error("Extract legacy Word document error:", error);
    return res.status(422).json({ success: false, message: "Could not extract text from this .doc file" });
  } finally {
    req.file.buffer.fill(0);
  }
}

async function updateInstituteTest(req, res) {
  const { title, description, totalMarks, durationMinutes, testDate, dueDate, resultDeclarationDate, questions, courseId, batchId, studentId, screenRecording, autoSubmitOnLeave } = req.body;
  if (!title || !Number.isInteger(Number(totalMarks)) || !Number.isInteger(Number(durationMinutes)) || Number(durationMinutes) < 1 || (!batchId && !studentId)) {
    return res.status(400).json({ success: false, message: "Provide a title, positive marks and duration, and a batch or student assignment" });
  }
  try {
    validateTestBlocks(questions);
    const questionIds = questions.map((question) => question.id).filter(Boolean);
    if (new Set(questionIds).size !== questionIds.length) {
      throw new Error("A test item cannot be included more than once");
    }
  } catch (e) {
    return res.status(400).json({ success: false, message: e.message });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query("SELECT id FROM tests WHERE id=$1 AND institute_id=$2 FOR UPDATE", [req.params.id, req.user.instituteId]);
    if (!existing.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Test not found" });
    }
    const attempts = await client.query("SELECT 1 FROM test_attempts WHERE test_id=$1 LIMIT 1", [req.params.id]);
    if (attempts.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ success: false, message: "A test cannot be edited after a student has started it" });
    }
    if (courseId) {
      const valid = await client.query("SELECT 1 FROM courses WHERE id=$1 AND institute_id=$2", [courseId, req.user.instituteId]);
      if (!valid.rowCount) throw new Error("Invalid course");
    }
    if (batchId) {
      const valid = await client.query("SELECT 1 FROM batches WHERE id=$1 AND institute_id=$2", [batchId, req.user.instituteId]);
      if (!valid.rowCount) throw new Error("Invalid batch");
    }
    if (studentId) {
      const valid = await client.query("SELECT 1 FROM students WHERE id=$1 AND institute_id=$2", [studentId, req.user.instituteId]);
      if (!valid.rowCount) throw new Error("Invalid student");
    }
    await client.query(
      `UPDATE tests SET title=$1,description=$2,total_marks=$3,duration_minutes=$4,test_date=$5,result_declaration_date=$6,screen_recording=$7,auto_submit_on_leave=$8,course_id=COALESCE($9,course_id),status=CASE WHEN status='DRAFT' THEN 'ACTIVE' ELSE status END WHERE id=$10 AND institute_id=$11`,
      [title, description || null, totalMarks, durationMinutes, testDate || null, resultDeclarationDate || null, screenRecording === true, autoSubmitOnLeave === true, courseId || null, req.params.id, req.user.instituteId],
    );
    const retainedIds = questions.map((question) => question.id).filter(Boolean);
    await client.query(
      "DELETE FROM questions WHERE test_id=$1 AND NOT (id = ANY($2::uuid[]))",
      [req.params.id, retainedIds],
    );
    for (const [position, block] of questions.entries()) {
      const contentType = contentTypeOf(block);
      const isQuestion = contentType === "QUESTION";
      const values = [
        normalizeQuestionContent(block.question),
        isQuestion ? block.optionA ?? block.option_a : null,
        isQuestion ? block.optionB ?? block.option_b : null,
        isQuestion ? block.optionC ?? block.option_c : null,
        isQuestion ? block.optionD ?? block.option_d : null,
        isQuestion ? block.correctOption || block.correct_option : null,
        isQuestion ? Number(block.marks) || 1 : 0,
        contentType,
        position,
        block.metadata && typeof block.metadata === "object" && !Array.isArray(block.metadata)
          ? block.metadata
          : {},
      ];
      if (block.id) {
        const updated = await client.query(
          "UPDATE questions SET question=$1,option_a=$2,option_b=$3,option_c=$4,option_d=$5,correct_option=$6,marks=$7,content_type=$8,sort_order=$9,metadata=$10 WHERE id=$11 AND test_id=$12",
          [...values, block.id, req.params.id],
        );
        if (!updated.rowCount) throw new Error("Invalid test item");
      } else {
        await client.query(
          "INSERT INTO questions (question,option_a,option_b,option_c,option_d,correct_option,marks,content_type,sort_order,metadata,test_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
          [...values, req.params.id],
        );
      }
    }
    const updatedAssignment = await client.query(
      "UPDATE test_assignments SET batch_id=$1,student_id=$2,due_date=$3,status='ACTIVE' WHERE test_id=$4 AND institute_id=$5 RETURNING id",
      [batchId || null, studentId || null, dueDate || null, req.params.id, req.user.instituteId],
    );
    if (!updatedAssignment.rowCount) {
      await client.query(
        "INSERT INTO test_assignments (test_id,institute_id,batch_id,student_id,due_date) VALUES ($1,$2,$3,$4,$5)",
        [req.params.id, req.user.instituteId, batchId || null, studentId || null, dueDate || null],
      );
    }
    await client.query("COMMIT");
    await notifyTestAssigned({
      instituteId: req.user.instituteId,
      testId: req.params.id,
      title: req.body.title,
      batchId,
      studentId,
    });
    return res.json({ success: true, message: "Test updated" });
  } catch (e) {
    await client.query("ROLLBACK");
    const status = e.message.startsWith("Invalid") || e.message.startsWith("Each") || e.message.startsWith("A test item") ? 400 : 500;
    return res.status(status).json({ success: false, message: e.message || "Could not update test" });
  } finally {
    client.release();
  }
}

async function deleteInstituteTestItem(req, res) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const test = await client.query(
      "SELECT id FROM tests WHERE id=$1 AND institute_id=$2 FOR UPDATE",
      [req.params.id, req.user.instituteId],
    );
    if (!test.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Test not found" });
    }
    const attempts = await client.query(
      "SELECT 1 FROM test_attempts WHERE test_id=$1 LIMIT 1",
      [req.params.id],
    );
    if (attempts.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({
        success: false,
        message: "A test cannot be edited after a student has started it",
      });
    }
    const item = await client.query(
      "SELECT id,content_type FROM questions WHERE id=$1 AND test_id=$2 FOR UPDATE",
      [req.params.itemId, req.params.id],
    );
    if (!item.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, message: "Test item not found" });
    }
    if (item.rows[0].content_type === "QUESTION") {
      const count = await client.query(
        "SELECT COUNT(*)::int AS count FROM questions WHERE test_id=$1 AND content_type='QUESTION'",
        [req.params.id],
      );
      if (count.rows[0].count <= 1) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          success: false,
          message: "A test must have at least one question",
        });
      }
    }
    await client.query("DELETE FROM questions WHERE id=$1", [req.params.itemId]);
    await client.query("COMMIT");
    return res.json({ success: true, message: "Test item deleted" });
  } catch (e) {
    await client.query("ROLLBACK");
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not delete test item" });
  } finally {
    client.release();
  }
}

async function deleteInstituteTest(req, res) {
  try {
    const result = await pool.query("DELETE FROM tests WHERE id=$1 AND institute_id=$2 RETURNING id", [req.params.id, req.user.instituteId]);
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Test not found" });
    return res.json({ success: true, message: "Test deleted" });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not delete test" });
  }
}

async function getStudentTests(req, res) {
  try {
    const r = await pool.query(
      `SELECT DISTINCT t.id,t.title,t.description,t.total_marks,t.duration_minutes,t.test_date,t.result_declaration_date,t.created_at,t.screen_recording,t.auto_submit_on_leave,a.due_date,ts.submitted_at,
         (tr.id IS NOT NULL AND (t.result_declaration_date IS NULL OR t.result_declaration_date <= CURRENT_DATE)) AS result_available,
         CASE WHEN t.result_declaration_date IS NULL OR t.result_declaration_date <= CURRENT_DATE THEN tr.marks_obtained END AS marks_obtained,
         CASE WHEN t.result_declaration_date IS NULL OR t.result_declaration_date <= CURRENT_DATE THEN tr.percentage END AS percentage
       FROM students s
       JOIN test_assignments a ON a.status='ACTIVE'
       JOIN tests t ON t.id=a.test_id AND t.status='ACTIVE' AND t.institute_id=s.institute_id AND a.institute_id=s.institute_id
       LEFT JOIN test_submissions ts ON ts.test_id=t.id AND ts.student_id=s.id
       LEFT JOIN test_results tr ON tr.test_id=t.id AND tr.student_id=s.id
       WHERE s.user_id=$1 AND (
         a.student_id=s.id OR
         (a.batch_id IS NOT NULL AND EXISTS (
           SELECT 1 FROM enrollments e
           WHERE e.student_id=s.id AND e.batch_id=a.batch_id
             AND e.institute_id=s.institute_id AND e.status='ACTIVE'
         ))
       )
       ORDER BY t.created_at DESC`,
      [req.user.userId],
    );
    return res.json({ success: true, data: r.rows });
  } catch (e) {
    console.error(e);
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch tests" });
  }
}
async function getStudentTestResult(req, res) {
  try {
    const availability = await pool.query(
      `SELECT t.result_declaration_date,
         (t.result_declaration_date IS NULL OR t.result_declaration_date <= CURRENT_DATE) AS result_available
       FROM students s
       JOIN test_submissions sub ON sub.student_id=s.id AND sub.test_id=$1
       JOIN tests t ON t.id=sub.test_id AND t.institute_id=s.institute_id
       WHERE s.user_id=$2`,
      [req.params.id, req.user.userId],
    );
    if (!availability.rowCount) {
      return res.status(404).json({
        success: false,
        message: "Submitted test result not found",
      });
    }
    if (!availability.rows[0].result_available) {
      return res.status(403).json({
        success: false,
        message: "The test result has not been declared yet",
        resultDeclarationDate: availability.rows[0].result_declaration_date,
      });
    }
    const result = await pool.query(
      `SELECT t.id,t.title,t.total_marks,t.result_declaration_date,tr.marks_obtained,tr.percentage,sub.submitted_at,
         COALESCE(json_agg(json_build_object(
           'id',q.id,'question',q.question,'content_type',q.content_type,'option_a',q.option_a,'option_b',q.option_b,
           'option_c',q.option_c,'option_d',q.option_d,'marks',q.marks,
           'correct_option',q.correct_option,'selected_option',sub.answers->>q.id::text,
           'is_correct',(sub.answers->>q.id::text)=q.correct_option,
           'marks_earned',CASE WHEN (sub.answers->>q.id::text)=q.correct_option THEN q.marks ELSE 0 END
         ) ORDER BY q.sort_order,q.created_at,q.id) FILTER (WHERE q.id IS NOT NULL),'[]'::json) AS questions
       FROM students s
       JOIN test_submissions sub ON sub.student_id=s.id AND sub.test_id=$1
       JOIN tests t ON t.id=sub.test_id AND t.institute_id=s.institute_id
       JOIN test_results tr ON tr.test_id=t.id AND tr.student_id=s.id
       LEFT JOIN questions q ON q.test_id=t.id AND q.content_type='QUESTION'
       WHERE s.user_id=$2
       GROUP BY t.id,tr.id,sub.id`,
      [req.params.id, req.user.userId],
    );
    if (!result.rowCount) return res.status(404).json({ success: false, message: "Submitted test result not found" });
    return res.json({ success: true, data: result.rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not load test result" });
  }
}
async function getTestForStudent(req, res) {
  try {
    const r = await pool.query(
      `SELECT q.id,q.question,q.content_type,q.option_a,q.option_b,q.option_c,q.option_d,q.marks,t.duration_minutes,t.screen_recording,t.auto_submit_on_leave,ta.started_at,q.created_at
       FROM questions q
       JOIN tests t ON t.id=q.test_id
       LEFT JOIN test_attempts ta ON ta.test_id=t.id AND ta.student_id=(SELECT id FROM students WHERE user_id=$2)
       WHERE q.test_id=$1 AND t.status='ACTIVE' AND EXISTS (
         SELECT 1 FROM students s
         JOIN test_assignments a ON a.test_id=t.id AND a.status='ACTIVE' AND a.institute_id=s.institute_id
         WHERE s.user_id=$2 AND s.institute_id=t.institute_id AND (
           a.student_id=s.id OR
           (a.batch_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM enrollments e
             WHERE e.student_id=s.id AND e.batch_id=a.batch_id
               AND e.institute_id=s.institute_id AND e.status='ACTIVE'
           ))
         )
       )
       ORDER BY q.sort_order,q.created_at,q.id`,
      [req.params.id, req.user.userId],
    );
    if (!r.rowCount)
      return res
        .status(404)
        .json({ success: false, message: "Assigned active test not found" });
    return res.json({ success: true, data: r.rows });
  } catch (e) {
    console.error(e);
    return res
      .status(500)
      .json({ success: false, message: "Failed to load test" });
  }
}
async function startTest(req, res) {
  try {
    const r = await pool.query(
      `INSERT INTO test_attempts (test_id,student_id)
       SELECT $1,s.id FROM students s
       WHERE s.user_id=$2 AND EXISTS (
         SELECT 1 FROM tests t
         JOIN test_assignments a ON a.test_id=t.id AND a.status='ACTIVE' AND a.institute_id=s.institute_id
         WHERE t.id=$1 AND t.status='ACTIVE' AND t.institute_id=s.institute_id AND (
           a.student_id=s.id OR
           (a.batch_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM enrollments e
             WHERE e.student_id=s.id AND e.batch_id=a.batch_id
               AND e.institute_id=s.institute_id AND e.status='ACTIVE'
           ))
         )
       )
       ON CONFLICT (test_id,student_id) DO UPDATE SET test_id=EXCLUDED.test_id
       WHERE test_attempts.submitted_at IS NULL
       RETURNING started_at,
         (started_at + ((SELECT duration_minutes FROM tests WHERE id=$1) * interval '1 minute')) AS deadline,
         (SELECT screen_recording FROM tests WHERE id=$1) AS screen_recording,
         (SELECT auto_submit_on_leave FROM tests WHERE id=$1) AS auto_submit_on_leave`,
      [req.params.id, req.user.userId],
    );
    if (!r.rowCount) return res.status(404).json({ success: false, message: "Assigned active test not found or already submitted" });
    return res.json({ success: true, data: r.rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ success: false, message: "Could not start test" });
  }
}
async function submitTest(req, res) {
  const { answers = {} } = req.body;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const student = await client.query(
      "SELECT id,institute_id FROM students WHERE user_id=$1",
      [req.user.userId],
    );
    if (!student.rowCount) throw new Error("Student not found");
    const attempt = await client.query(
      `SELECT ta.started_at,ta.submitted_at,t.duration_minutes,t.result_declaration_date,
         (t.result_declaration_date IS NULL OR t.result_declaration_date <= CURRENT_DATE) AS result_available
       FROM test_attempts ta
       JOIN tests t ON t.id=ta.test_id
       WHERE ta.test_id=$1 AND ta.student_id=$2
       FOR UPDATE`,
      [req.params.id, student.rows[0].id],
    );
    if (!attempt.rowCount) throw new Error("Start this test before submitting");
    if (attempt.rows[0].submitted_at) throw new Error("Test already submitted");
    const qs = await client.query(
      "SELECT id,correct_option,marks FROM questions WHERE test_id=$1 AND content_type='QUESTION'",
      [req.params.id],
    );
    if (!qs.rowCount) throw new Error("Test not found");
    let score = 0,
      total = 0;
    qs.rows.forEach((q) => {
      total += Number(q.marks);
      if (answers[q.id] === q.correct_option) score += Number(q.marks);
    });
    const percent = total ? (score * 100) / total : 0;
    await client.query(
      "INSERT INTO test_submissions (test_id,student_id,answers) VALUES ($1,$2,$3)",
      [req.params.id, student.rows[0].id, answers],
    );
    await client.query(
      "UPDATE test_attempts SET submitted_at=CURRENT_TIMESTAMP WHERE test_id=$1 AND student_id=$2",
      [req.params.id, student.rows[0].id],
    );
    const result = await client.query(
      "INSERT INTO test_results (institute_id,test_id,student_id,marks_obtained,percentage) VALUES ($1,$2,$3,$4,$5) RETURNING *",
      [
        student.rows[0].institute_id,
        req.params.id,
        student.rows[0].id,
        score,
        percent,
      ],
    );
    await client.query(
      `INSERT INTO notifications (institute_id,title,message,type,created_by) VALUES ($1,'Test completed','A student completed a test','RESULT',$2)`,
      [student.rows[0].institute_id, req.user.userId],
    );
    await client.query("COMMIT");
    const responseData = attempt.rows[0].result_available
      ? { ...result.rows[0], result_available: true }
      : {
          id: result.rows[0].id,
          test_id: result.rows[0].test_id,
          student_id: result.rows[0].student_id,
          submitted_at: result.rows[0].submitted_at,
          result_declaration_date: attempt.rows[0].result_declaration_date,
          result_available: false,
        };
    return res.status(201).json({ success: true, data: responseData });
  } catch (e) {
    await client.query("ROLLBACK");
    return res
      .status(e.code === "23505" ? 409 : 400)
      .json({ success: false, message: e.message || "Failed to submit test" });
  } finally {
    client.release();
  }
}

async function listAssignedTestStudents(req, res) {
  try {
    const test = await pool.query(
      "SELECT id FROM tests WHERE id=$1 AND institute_id=$2",
      [req.params.id, req.user.instituteId],
    );
    if (!test.rowCount) {
      return res.status(404).json({ success: false, message: "Test not found" });
    }

    const result = await pool.query(
      `WITH assigned_students AS (
         SELECT a.due_date, s.id AS student_id
         FROM test_assignments a
         JOIN students s ON s.id=a.student_id AND s.institute_id=a.institute_id
         WHERE a.test_id=$1 AND a.institute_id=$2 AND a.status='ACTIVE' AND a.student_id IS NOT NULL
         UNION ALL
         SELECT a.due_date, s.id AS student_id
         FROM test_assignments a
         JOIN enrollments e ON e.batch_id=a.batch_id AND e.institute_id=a.institute_id AND e.status='ACTIVE'
         JOIN students s ON s.id=e.student_id AND s.institute_id=a.institute_id
         WHERE a.test_id=$1 AND a.institute_id=$2 AND a.status='ACTIVE' AND a.batch_id IS NOT NULL
       ), roster AS (
         SELECT student_id, MAX(due_date) AS due_date
         FROM assigned_students
         GROUP BY student_id
       )
       SELECT s.id AS student_id, u.name, s.admission_number, r.due_date,
         ta.started_at, ta.submitted_at,tr.marks_obtained,tr.percentage,t.total_marks,
         CASE WHEN ta.id IS NULL THEN 'PENDING' ELSE 'ATTEMPTED' END AS attempt_status
       FROM roster r
       JOIN students s ON s.id=r.student_id
       JOIN users u ON u.id=s.user_id
       JOIN tests t ON t.id=$1
       LEFT JOIN test_attempts ta ON ta.test_id=$1 AND ta.student_id=s.id
       LEFT JOIN test_results tr ON tr.test_id=$1 AND tr.student_id=s.id
       ORDER BY u.name`,
      [req.params.id, req.user.instituteId],
    );
    return res.json({ success: true, data: result.rows });
  } catch (error) {
    console.error("Fetch assigned test students error:", error);
    return res.status(500).json({ success: false, message: "Could not fetch assigned students" });
  }
}

async function latestToppers(req, res) {
  try {
    const r = await pool.query(
      `SELECT DISTINCT ON (tr.test_id) tr.test_id,t.title,u.name AS topper_name,tr.marks_obtained,tr.percentage FROM test_results tr JOIN tests t ON t.id=tr.test_id JOIN students s ON s.id=tr.student_id JOIN users u ON u.id=s.user_id WHERE tr.institute_id=$1 ORDER BY tr.test_id,tr.marks_obtained DESC,tr.submitted_at ASC`,
      [req.user.instituteId],
    );
    return res.json({ success: true, data: r.rows.slice(0, 5) });
  } catch (e) {
    return res
      .status(500)
      .json({ success: false, message: "Failed to fetch toppers" });
  }
}
async function deactivateTest(req, res) {
  try {
    const t = await pool.query(
      "UPDATE tests SET status='INACTIVE' WHERE id=$1 AND institute_id=$2 RETURNING *",
      [req.params.id, req.user.instituteId],
    );
    if (!t.rowCount)
      return res
        .status(404)
        .json({ success: false, message: "Test not found" });
    await pool.query(
      `INSERT INTO notifications (institute_id,title,message,type,created_by,recipient_user_id) SELECT DISTINCT s.institute_id,'Test missed','A test was deactivated before the student submitted it','TEST',$2,p.user_id FROM students s JOIN parent_students ps ON ps.student_id=s.id JOIN parents p ON p.id=ps.parent_id JOIN test_assignments a ON a.test_id=$1 AND (a.student_id=s.id OR a.batch_id IN (SELECT batch_id FROM enrollments WHERE student_id=s.id)) LEFT JOIN test_submissions x ON x.test_id=a.test_id AND x.student_id=s.id WHERE x.id IS NULL`,
      [req.params.id, req.user.userId],
    );
    return res.json({
      success: true,
      message: "Test deactivated and notifications created",
    });
  } catch (e) {
    console.error(e);
    return res
      .status(500)
      .json({ success: false, message: "Failed to deactivate test" });
  }
}
module.exports = {
  createTest,
  saveInstituteTestDraft,
  listInstituteTests,
  getInstituteTest,
  listInstituteQuestionBank,
  checkQuestionImportDuplicates,
  importApprovedQuestionBankItems,
  extractLegacyDoc,
  listAssignedTestStudents,
  updateInstituteTest,
  deleteInstituteTest,
  deleteInstituteTestItem,
  getStudentTests,
  getStudentTestResult,
  getTestForStudent,
  startTest,
  submitTest,
  latestToppers,
  deactivateTest,
};
