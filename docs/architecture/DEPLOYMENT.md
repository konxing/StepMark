# StepMark deployment and verification

## Current state
Multiuser Alpha. The maintained `main` branch contains working authenticated account/WeChat endpoints, owner-scoped habits, experimental reasoning tasks, audited opportunity correction and PostgreSQL integration tests. **Not production cleared**. No modification to AI Chat Web.

## Windows + PostgreSQL local setup
1. Install Node.js 22+, PostgreSQL 16+ and Git. Create a database and least-privilege test user.
2. Check out `main` (`git switch main`); pull the latest commits (`git pull --ff-only`).
3. Run `npm ci`, then copy `apps/web/.env.example` to `apps/web/.env`.
4. Set `DATABASE_URL`, `APP_ORIGIN=http://localhost:3000`, and a new `RATE_LIMIT_SECRET`. Configure `RESEND_API_KEY` and `AUTH_FROM_EMAIL` when email password recovery is needed.
5. Run `npm run db:generate`, `npm run db:deploy --workspace @stepmark/web`, `npm run db:seed --workspace @stepmark/web`.
6. For a database without a usable email account, run `./deploy/windows/create-local-account.ps1 -Email operator@example.test` on Windows to create the first account. The complete Windows installer can do this during setup.
7. Set `STEPMARK_ADMIN_EMAIL` to the selected existing email account and run `npm run dev`. The packaged Windows service reads `config/.env`, and Docker Compose reads `deploy/production.env`. Apply configuration changes by restarting the service or recreating the container.
8. Sign in at `/login` and use **账户与设置 → 添加用户**. The administrator supplies an initial password. Choose a replacement administrator in the deployment configuration before deleting the current administrator account.

## WeChat
- Obtain a legitimate mini-program AppID through WeChat; set server-only WECHAT_APP_ID and WECHAT_APP_SECRET.
- Register the HTTPS request domain in official mini-program backend. Put only PUBLIC API base URL in `apps/wechat-miniapp/config.js`.
- Import native project into WeChat developer tools. HTTPS, code2Session and token revocation must be validated with official accounts.
- Only a WeChat OpenID with an existing StepMark identity may sign in. An unlinked OpenID receives a prompt to contact the administrator.

## Production tasks
- Provision DB and runtime credentials separately, backups with restore testing, migration rollback strategy.
- Check security gate list in SECURITY.md; especially CSP, WAF, sender verification, domain/TLS, legal documents and pen test.
- Deploy migrations via `npm run db:deploy --workspace @stepmark/web` with a migrator role, not by allowing runtime to create schema.
- Run `npm run db:prune --workspace @stepmark/web` as a trusted daily scheduled server task to remove expired rate buckets and session artefacts.
- Keep Next.js server and PostgreSQL in a trusted network; no direct database port exposed publicly.
- Benchmark on target hardware with real CDN and DB network; public/local only read-only Node smoke test: `node apps/web/scripts/perf-http.mjs`.

## Safety warnings
- Demo reasoning items are public in `prisma/seed.ts` (including answers) and are not psychometrically calibrated. Raw task score must not be sold as a human skill percentile or a secure independent test.
- For any new private candidate reasoning bank, use [offline private-bank admission](../../docs/research/PRIVATE_RESEARCH_BANK_ADMISSION_2026-11-17.md) on a file stored outside this git checkout. The CLI validates **structure only**; it does not publish, encrypt or store the questions in the production database.
- Behavior completion cannot directly add ability points.
- The Resend email integration sends recovery mail synchronously and can take multiple seconds when the provider is slow.
