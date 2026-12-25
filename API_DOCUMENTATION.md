# Shikvanta API

Base URL: `/api`. Send `Authorization: Bearer <token>` to every endpoint except health and login. Most requests and responses use JSON; the legacy Word extraction endpoint accepts a multipart upload and returns JSON. Login at `POST /auth/login` with `email` and `password`.

## Super-admin

| Method | Path | Purpose / body |
|---|---|---|
| GET | `/super-admin/dashboard` | Platform totals |
| GET | `/super-admin/institutes` | List institutes |
| POST | `/super-admin/institutes` | Create institute and admin: `name, adminName, adminEmail, adminPassword` (optional contact/address fields) |
| PUT | `/super-admin/institutes/:id` | Edit institute contact/address fields |
| PATCH | `/super-admin/institutes/:id/status` | Block/unblock: `{ "status": "SUSPENDED" }`; use `ACTIVE` or `TRIAL` to restore |
| DELETE | `/super-admin/institutes/:id` | Delete an institute and tenant-owned data |
| GET | `/super-admin/plans` | List subscription plans |
| POST | `/super-admin/plans` | Create: `name, studentLimit, durationMonths, price`; optional `teacherLimit, description, features` |
| PUT | `/super-admin/plans/:id` | Edit plan fields, including `isActive` |
| DELETE | `/super-admin/plans/:id` | Deletes only if it has no active/trial subscription |
| POST | `/subscriptions/institutes/:instituteId` | Assign legacy subscription plan: `{ "planId", "startDate" }` |

Blocked/expired institutes are rejected by authentication on subsequent protected requests.

## Product enquiries

| Method | Path | Purpose / body |
|---|---|---|
| POST | `/enquiries` | Public product enquiry: `{ "fullName", "mobile", "email", "enquiry" }` |
| GET | `/enquiries` | Super-admin list of the latest 500 enquiries |
| PATCH | `/enquiries/:id/contacted` | Super-admin status update: `{ "contacted": true }` or `{ "contacted": false }` |

The public `POST /enquiries` route does not require an Authorization header. Enquiry submissions are limited to 5 per IP per 15 minutes. For existing databases, run `database/migrations/006_product_enquiries.sql` after migration 005. The new table is included in `database/schema.sql` for fresh databases.

## Institute admin

| Method | Path | Purpose / body |
|---|---|---|
| GET/POST | `/institute/courses` | List/create course; create needs `name`, optional `description` |
| PUT/DELETE | `/institute/courses/:id` | Edit/delete own course |
| GET/POST | `/institute/batches` | List/create: `name`, optional `courseId,startDate,endDate,startTime,endTime,roomNumber` |
| PUT/DELETE | `/institute/batches/:id` | Edit/delete own batch |
| GET | `/institute/students` | List students |
| GET | `/institute/students/:id/record` | Student test attempts, fee balances and submissions, and completed attendance sessions |
| POST | `/institute/students` | Add student: `name,email,password,admissionNumber`, optional parent/profile fields and `batchId`; fees: `feePaying` boolean and, when true, `feeFrequency` (`ONE_TIME` or `MONTHLY`) plus `feeAmount`. Monthly plans require a batch with an end date. |
| PUT/DELETE | `/institute/students/:id` | Edit/delete student |
| GET | `/fees/summary` | Existing pending counts, overdue counts, outstanding and lifetime received totals by fee frequency |
| GET | `/fees/dashboard?startDate=&endDate=` | Date-filtered collection, total outstanding, collected students, and overdue students |
| GET | `/fees/transactions?status=&frequency=&batchId=&startDate=&endDate=` | Institute fee items across paid, pending, partial, and overdue states (up to 500 records) |
| GET | `/fees/pending?frequency=ONE_TIME\|MONTHLY` | Pending student fee items, optionally filtered by frequency |
| GET | `/fees/students/:studentId` | Fee invoice history for a student |
| GET | `/fees/submissions/pending` | Pending student payment submissions; requires `database/migrations/005_student_fee_submissions.sql` (returns `503` if it has not been applied) |
| PATCH | `/fees/:feeId/receive` | Record a full or partial payment: `amount,paymentMethod,paymentDate`, optional `transactionId,remarks,idempotencyKey`. Returns receipt details; rejects payments above the current balance |
| GET | `/fees/payments?startDate=&endDate=&search=&paymentMethod=` | Institute-scoped payment/refund history |
| GET | `/fees/payments/:paymentId` | Payment details and institute receipt information |
| POST | `/fees/payments/:paymentId/refund` | Append a partial/full refund transaction: `{ "amount", "reason", "idempotencyKey" }`; original payment is retained |
| GET | `/fees/reports?type=&startDate=&endDate=` | CSV-ready `daily_collection`, `monthly_collection`, `outstanding_fees`, `overdue_fees`, `batch_collection`, `student_ledger`, `payment_mode`, or `adjustments_refunds` report rows |
| GET | `/fees/reminders?daysAhead=7` | Read-only upcoming, due-today, and overdue balances (0–90 days); response marks delivery unconfigured and does not send messages |
| GET/POST | `/fees/structures` | List or create course/batch fee structures, with one-time, monthly, quarterly, half-yearly, or custom schedules |
| PATCH | `/fees/structures/:structureId/status` | Activate/deactivate a fee structure without deleting its assigned fee history: `{ "active": true }` |
| POST | `/fees/structures/:structureId/assign` | Generate invoices for selected institute students: `{ "studentIds", "startDate", "discountAmount", "scholarshipAmount" }`; installment amounts are distributed in cents and assignments are deduplicated |
| POST | `/fees/students/:studentId/fees/:feeId/adjustments` | Apply an audited discount or scholarship to an unpaid balance: `{ "adjustmentType": "DISCOUNT\|SCHOLARSHIP", "amount", "reason" }` |
| POST | `/tests` | Create and assign a test. Needs `title,totalMarks,questions` (exactly 50), and `batchId` and/or `studentId`; optional `courseId,description,durationMinutes,testDate,dueDate`. Each question: `question` (supports plain text and Markdown, including `![alt](image-url)`), `optionA,optionB,optionC,optionD,correctOption,marks`. Existing databases should apply `database/migrations/009_test_course_id.sql` to persist test course IDs. |
| POST/PUT | `/tests/drafts` and `/tests/drafts/:id` | Save or update an institute test draft. Incomplete details and questions are allowed; drafts are not assigned to students until published. |
| GET | `/tests/toppers/latest` | Toppers for the latest available test results (maximum 5) |
| GET | `/tests/question-bank?search=&courseId=` | Search up to 50 items from the logged-in institute’s non-draft tests and imported question bank; optionally filter by course. The current test editor only allows adding MCQs with four options, a correct answer, and no internal-choice branch. |
| POST | `/tests/question-import/duplicates` | Check up to 200 extracted question texts against the logged-in institute’s questions: `{ "questions": ["..."] }`. No document is uploaded or stored by this endpoint. |
| POST | `/tests/question-import/doc` | Extract text from one legacy `.doc` file (maximum 20 MB). The authenticated upload is held in memory only and discarded after extraction. |
| POST | `/tests/question-bank/import` | Persist only reviewed items with `approved: true`; requires `questions` with question text, type and positive marks. Supports optional `courseId,boardName,classLevel,subjectName,skipDuplicates`. Uploaded source files are never sent to or stored by this endpoint. |
| PATCH | `/tests/:id/deactivate` | Close a test and create missed-test notifications |

Fee dashboard, receipts, and structure endpoints require `database/migrations/011_fee_management_upgrade.sql` on existing databases. Apply the migration before deploying the upgraded fee UI. New databases created from `database/schema.sql` already include these fields and tables.

## Student

| Method | Path | Purpose |
|---|---|---|
| GET | `/tests/my` | Assigned active tests plus own results/submission state |
| POST/DELETE | `/auth/push-devices` | Authenticated mobile user registers `{ "token": "FCM registration token", "platform": "ios" }` or removes `{ "token": "..." }`. Call POST after login and whenever the FCM token refreshes; DELETE on logout. |
| GET | `/tests/:id` | Load assigned test questions (correct answers are never returned) |
| POST | `/tests/:id/submit` | Submit once: `{ "answers": { "question-uuid": "A" } }`; returns marks and percentage |

## Parent

| Method | Path | Purpose |
|---|---|---|
| GET | `/parent/performance` | Results of linked children |
| GET | `/parent/notifications` | Institute notifications, including missed-test notices |

Parents must have a `users` record with role `PARENT`, a `parents` record, and a `parent_students` link to each child. The current API does not yet expose parent onboarding; create those relationships through an admin migration/seed until an onboarding UI is added.

## Database setup

For a new database, run `database/schema.sql`. For existing databases, run migrations in order: `001_test_module.sql`, `002_test_controls.sql`, [003_attendance_sessions.sql](database/migrations/003_attendance_sessions.sql), [004_fee_plans.sql](database/migrations/004_fee_plans.sql), [005_student_fee_submissions.sql](database/migrations/005_student_fee_submissions.sql), [006_product_enquiries.sql](database/migrations/006_product_enquiries.sql), `007_test_result_declaration_date.sql`, `008_test_paragraphs.sql`, `009_test_course_id.sql`, [010_question_import.sql](database/migrations/010_question_import.sql), [011_fee_management_upgrade.sql](database/migrations/011_fee_management_upgrade.sql), and [012_push_devices.sql](database/migrations/012_push_devices.sql). Configure `DATABASE_URL`, `JWT_SECRET`, and optionally `FRONTEND_URL`. To send pushes, set `FIREBASE_SERVICE_ACCOUNT_JSON` to the Firebase service account JSON (or `GOOGLE_APPLICATION_CREDENTIALS` to its file path). Install dependencies with `npm install`, then start with `npm run dev`.
