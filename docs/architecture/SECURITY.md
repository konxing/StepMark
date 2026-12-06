# StepMark security gates and threat model

**Status: implemented multiuser security core, but NOT production cleared.**
This document distinguishes controls verified by tests from controls still required at deployment. Last updated 2026-11-10.

## Implemented, tested on ephemeral PostgreSQL

- Account creation requires the designated administrator's Web session and same-origin requests. Each creation is rate-limited and recorded in the audit log. Password sign-in uses salted scrypt hashes and generic failures. Email recovery requires Resend.
- Web sessions: random opaque token, SHA-256 hash stored in database, HttpOnly/SameSite=Lax/production Secure cookies, 14-day expiry, revocation. Session revocation tested.
- WeChat: official code2Session exchanged against a fixed HTTPS upstream on the server, app secret server-only, consumed code hashes prevent reuse, OpenID maps to canonical local identity. 24-hour random bearer token, hashed in DB. **Do not claim this links existing email and WeChat accounts**.
- API-owned habit/attempt queries use authenticated server principal and userId. PostgreSQL integration tests show A cannot access B's habits or event records. URLs and UUIDs are not authorization.
- Mutation CSRF origin check and Fetch Metadata check on web-cookie endpoints; bearer tokens use Authorization headers. Strict bounded JSON, schema validation, size limits, restricted task forms.
- Owner-scoped paginated export and explicit password reauthentication for destructive web account deletion; reset invalidates sessions.
- Single-use task submissions per user+task (DB unique constraint) and idempotent habit opportunity events (DB unique constraint), avoiding race-based duplicates.
- Rate-limiting persisted in indexed database buckets (atomic upserts); cleanup CLI is provided.
- Public catalog cached without private fields; private responses no-store. AI judgment cannot directly alter latent ability.
- Dependency lockfile, committed SQL migrations, CI tests/build/audit and actual PostgreSQL integration tests.

## Production release blockers (all must be resolved)
- [ ] Deploy HTTPS with controlled reverse proxy and verified `APP_ORIGIN`, ensure HSTS only after TLS validated; configure domain-specific access logging without personal payloads.
- [ ] Harden CSP to a vetted nonce/hash-based policy (current Next.js header still allows `unsafe-inline` for script/style) and run browser regression tests.
- [ ] Review login abuse under real traffic and apply WAF and trusted-edge IP control. Trust forwarded client IP headers only when the edge overwrites them.
- [ ] Verify Resend sender identity, delivery failure recovery and anti-enumeration tests; limit mail provider cost and abuse. Check password reset UX.
- [ ] Complete production-accurate WeChat mini-program compliance, official domain verification, token storage/rotation threat review and API quota protection.
- [ ] Review retention, encryption at rest/backups, deletion and user data export with real policy/processor documentation; privacy page currently a **draft**.
- [ ] Adopt minimum-privilege DB role, distinguish migration vs runtime permissions. Consider PostgreSQL RLS as defense-in-depth after thoroughly testing per-user security context, rather than weakening existing server ownership checks.
- [ ] Perform independent threat modeling, SAST/dependency scans, manual pentest and tests for SSRF, reflected/stored XSS, SQL injection, cross-user data access, parameter pollution and credential abuse.
- [ ] Tighten operational observability: performance/error dashboards, least-privilege logging, backups/restore rehearsal, key rotation, session limits and storage alarms.
- [ ] Test concurrent traffic and p95 latency in staging on target hardware; current benchmark is local only and **does not establish public-service response time**.
- [ ] For AI modules, enforce explicit user consent, vendor DPA, short retentions, prompt-injection isolation, output schema, budgets, no arbitrary tool execution.

## Configuration rules
- `APP_ORIGIN`: exact browser origin, HTTPS in production; never infer it from attacker-controlled Host/X-Forwarded headers.
- `RATE_LIMIT_SECRET`: long independent random key shared across app replicas; never use CI example in production.
- `TRUSTED_CLIENT_IP_HEADER`: set only when a trusted proxy overwrites the chosen header; otherwise a shared fallback bucket limits abuse but can impede users.
- `DATABASE_URL`: not public; use server runtime role, pool limit and network firewall.
- `WECHAT_APP_SECRET` and `RESEND_API_KEY`: server-only secrets with periodic rotation.
- Raw mobile bearer tokens must not appear in logs; client should clear them on logout/expiry. Never expose session or password hashes via export.

## References
https://owasp.org/www-project-application-security-verification-standard/
https://owasp.org/API-Security/
https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html

## Habit diary, external AI and review privacy (2026-11-11)

- Personal feelings notes are optional and stored in a separate user-owned `HabitReflection` table with bounded 600-character input; never log their contents. Server returns only owner-scoped records.
- Sending a note to the AI service requires explicit per-entry consent and configured provider. Server addresses are a hard-coded allowlist (OpenAI/OpenRouter); secrets and upstream responses never enter client bundles or logs.
- AI work is deferred to a bounded, separately scheduled backend worker (<=10 pending notes per run, 8s request timeout), not part of the latency-sensitive HTTP write. Limited output JSON and exact quotation checks reject unsupported scores.
- AI output cannot change ability scores, user identity, self-rating, or activity history. It is provisional, versioned and ignored if confidence <0.65 or quotation absent.
- Habit progress is heuristic and unvalidated, deliberately bounded with insufficient subjective evidence. Prevent chart-driven coercion; allow users to skip notes and opt out of in-app review prompts.
- **Before production:** verify explicit third-party provider consent text, privacy policy/legal transfer notices, age and data retention limits, retry budget, stale worker job recovery, consent revocation and deletion of previously transmitted content per vendor contract. The draft privacy page is not final.
- No push notifications implemented; external reminders must use official permission and opt-in.


## Reflection retention and consent controls — follow-up

Owner-only `PATCH/PUT /api/v1/habits/:id/reflections/:reflectionId` withdraws consent for future AI processing and erases model-derived fields while retaining the user's own words and rating. `DELETE` erases the entire note in StepMark. Both require authenticated canonical userId; cookie-authenticated requests validate Origin. If the note is currently `PROCESSING`, return 409: an upstream request may already be in flight and cannot be guaranteed cancelled. Previously delivered text cannot be recalled from an external vendor merely by deleting it from our database. Retention, vendor deletion requests, user appeal and legal data processing arrangements remain production-release blockers.

Mini-program `wx.request` uses supported PUT rather than unsupported PATCH; backend maintains both route aliases with identical ownership checks. Both clients read no more than a few recent personal notes for interactive display. Diary text never belongs in query params, application logs, issue comments or telemetry.

Batch due-review endpoint only reads owner-scoped habits and returns limited data (title/id/status), with no raw personal notes or AI model outputs. It avoids N+1 request patterns.

## Account-owned opportunity correction audit (2026-11-11)

- `GET /api/v1/observations/:id` uses authenticated ownership checks on the event's habit, with no raw cross-account joins, and returns at most 20 correction rows per request. The requester must explicitly paginate to see older revisions.
- The personal export `kind=corrections` is filtered through `event.habit.userId`, and `kind=events` includes the current revision number. A deleted account cascades away its historical corrections; an archived habit remains accessible to its owner.
- No raw diary text, password, token, IP or third-party AI response is stored in the correction log. Neither the log nor event history is a scientifically validated automaticity measure. Multiuser and pagination integration tests cover this feature.

## Original reasoning form evidence and feedback boundaries

- Assessment forms are owner-scoped and require a server-side authenticated session. Unfinished forms disclose neither answers, correctness, nor explanations through task listing, score submission, or form overview.
- The follow-up form is locked until the owner's first form is complete and seven full days have elapsed since its last submission; submission and task-list endpoints both enforce the gate.
- Completion-specific item reviews and form summaries are returned only to that user. Historical submissions are immutable one-shots; seed is create-only (does not rewrite released tasks).
- Raw scores are demonstration evidence, not normed cognitive traits; these short independent forms have not been calibrated or proven equivalent. No ability estimate is generated by answering.

## Private skill coaching records

- Practice items are original examples in a separate versioned bank, with their own `PracticeAttempt` table and owner-scoped API. They are neither population-normed test items nor linked to official form scores.
- Only the authenticated user may fetch their coaching recommendation or submit a practice answer. A client cannot choose the user identity or self-report a score. Cookie mutations require same-origin; all submissions are bounded, rate-limited and at most once per practice item per UTC date.
- Immediate practice feedback is intentionally kept away from A/B form content and scoring. User export includes practice rows; account deletion cascades to those rows.

## Chat-command execution isolation (2026-11-12)

The optional chat-first UI is a bounded model-assisted action layer, not an unrestricted SQL agent. Every provider response is parsed against a strict enum and validated against the **current request's explicit user wording**, principal and owner-scoped habit ID. Only server-owned ORM functions mutate habits or log declared opportunities/notes. Model-inferred automaticity never becomes a user-selected self-report; ability estimates cannot be changed by this route. Ambiguous messages and guessed targets are clarified without writes. No raw messages or other users' records are sent to the model; only opted-in current text and the user's own habit titles/IDs.

The mutation replay receipt table is unique by user and request UUID. It contains a **keyed** SHA-256 digest of the message (not a reversible plaintext record), intent, and limited result. Ordinary chat replies aren't durably stored. The 30-day receipt expiration requires the `db:prune` scheduler; if omitted, the table grows and retention promises are unmet. Owner-only `kind=assistant_actions` export returns IDs, actions and summaries, excluding the HMAC digest. Account deletion cascades all receipts.

OpenAI/OpenRouter are the only built-in provider destinations, with bounded timeouts and explicit session opt-in on both web and WeChat. Verify provider policy, data transfer consent, storage/logging, cost limits and real response performance before public production launch. CI mock-planner/database tests prove ownership, duplicate-safe writes and refusal of model-selected foreign IDs; **they do not prove any external LLM model will reliably return compatible JSON or that its Chinese language understanding is accurate**.

## 2026-11-15 — Independent assessment answer confidentiality

Fixed an alternate-path answer-disclosure issue. Independent logic A/B forms intentionally defer results until all six questions have been submitted, but the general `GET /api/v1/assessments` returned individual `rawScore` immediately and the owner's paginated `/api/v1/account/export?kind=assessments` returned both score and `evidence.correct`. These made per-question feedback possible through unrelated APIs, contaminating a form designed for independent assessment.

- All public score-history and export responses now obey the same completed-form gate as `getLogicFormOverview`. Prior to completion (or if the form bank or attempt version is invalid), `rawScore:null`, `scoreDeferred:true` and export `evidence:{selectedKey}` preserve the person's choice while temporarily withholding correctness and scoring metadata.
- After six valid items, all six become visible in both APIs. Non-form historical assessments remain unchanged. No storage deletion or schema change.
- A mismatched `taskVersion` and current form version now make the overview unavailable rather than misleadingly showing old raw scores with new item answers; retroactively altered content under an unchanged version is still impossible to detect without signed/frozen task snapshots. Operational rule: published form items must be immutable.
- Postgres integration covers submission 1–5 (including export), completing item 6, independent tenant history and review gating.
- **Data access tradeoff:** in-progress assessment correctness fields are available upon form completion; individual chosen answers and timestamps remain exportable earlier. Explicit user access requests requiring full immediate scoring disclosure should be handled separately with the limitation that such disclosure may invalidate that assessment instance.

## 2026-11-15 — Published task content integrity without schema migration

The existing `taskVersion` guard catches a version mismatch but cannot detect accidental edits to a published multiple-choice item when its version label is unchanged. A modified answer key could cause the original accepted score to disagree with the review displayed later.

- New form submissions persist `evidence.taskContentSha256`, a SHA-256 over deterministically key-sorted complete JSON task content (including answer key and explanations). The form overview checks this digest against the **current** task before declaring a form completed, allowing the review to show its answer key, or unlocking the B form. A mismatch marks the form `unavailable` and keeps score history/export deferred.
- Old attempts with **no** digest remain readable and are marked `legacy_unverified`; prior history is neither erased nor presented as verified fingerprints. Browser explicitly warns when a completed form contains legacy attempts.
- The digest is not an authentication signature. A sufficiently privileged DB editor can change both task content and stored digest. Operationally, **published tasks must be immutable**; versioning and immutable publication snapshots are still recommended before scientific norming.
- Deterministic unit tests check field-order independence, unchanged-version answer-key modifications, version drift and input rejection. No schema migration: Prisma's existing `AssessmentAttempt.evidence` JSON stores the fingerprint.

## Formless task publication hardening (2026-11-17)

Research items with a missing `formCode` could previously be exposed as generic standalone assessment tasks whenever `publishedAt` was in the past. The new `src/server/public-assessment-policy.ts` explicitly allows only the four existing public demonstration task IDs at `demo-1`. GET filters before reading task content, and POST rejects unknown formless IDs before scoring. Recognized A/B forms remain unchanged. This defense in depth is required even if research draft importing or DB administration is misconfigured; a later private bank release requires separate security review.
