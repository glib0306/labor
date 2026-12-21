# ILWMS: Integrated Labor and Workforce Management System

An offline web application built from [docs/ILWMS-SRS-001.md](docs/ILWMS-SRS-001.md). It runs fully on a local network: there are no CDNs, external fonts, cloud APIs or telemetry.

| Part | Folder | Technology | Port |
|---|---|---|---|
| API and web server | `backend/` | Node.js 12, Express 4, TypeScript, mysql2, ws | 3000 |
| Web UI | `frontend/` | Next.js 12 (static export), React 18, Material-UI 5 | served by the backend |
| AI engine | `ai-engine/` | Python 3.7, standard library only, CPU only | 5051 (localhost only) |
| Database | — | MySQL 5.6.3 or later | 3306 |

## What is built

Phase 1 (the foundation) and the core modules of section 8:

- **Security and administration:** login, account lockout, refresh-token sessions, forced password change, role-based permissions (19 roles, 60 permissions; new permissions are granted to existing roles at startup), department-scoped access, audit log, login history, user and role management, settings, and system status.
- **Organization:** companies, branches, cost centers, departments, job grades, positions, holidays, and the structure tree.
- **Employees:** profiles, contracts, assignments, transfers, terminations, contacts, skills, and expiring-contract reports. National IDs are encrypted and their disclosure is audited.
- **Attendance:** device ingest with batch upload and de-duplication, self-service clock in and out, processing of lateness, early leave, breaks, overtime, night shifts and holidays, corrections with approval, and device management.
- **Scheduling:** shift templates, bulk assignment with conflict, leave, skill and rest-period checks, approval, staffing checks, and overtime requests.
- **Leave:** leave types, prorated balances, requests with overlap and balance checks, approval, and cancellation.
- **Payroll:** salary components, tax brackets, loans, adjustments, and a run lifecycle:
  - calculate, approve, finalize
  - segregation of duties: the person who calculates a run cannot approve it
  - finalized runs and payslips are locked by database triggers
  - payslips carry a sha256 integrity check
- **AI (human review required):**
  - staffing and absenteeism forecasts with 80% intervals and hold-out error
  - attendance anomaly detection
  - a schedule optimizer
  - every output is stored as PENDING_REVIEW, and a schedule can only be applied after someone accepts it
- **Recruitment:** recruitment requests with approval, vacancies, applicants with encrypted ID numbers and encrypted document uploads (PDF, PNG, JPEG, DOCX up to 4 MB), a candidate pipeline (screening, interview, examination, selection), interview evaluations, job offers with a printable offer letter, hiring straight into an employee record, and an onboarding checklist.
- **Training and qualifications:** a course catalog, sessions with capacity, enrollment and employee requests with approval, attendance, exam results, and certificates. Passing a course issues a printable certificate and renews the skill it grants; an expired or revoked certificate makes the skill lapse, which scheduling and the AI optimizer respect.
- **Occupational safety:** a hazard register with a 5×5 risk matrix and risk assessments, inspections, accident and near-miss reports, investigations with root cause, corrective actions that someone other than the doer must verify, protective equipment stock and issue, safety-training coverage, and LTIFR/TRIR rates. Every employee can report hazards and near misses from self-service.
- **Projects, work orders and tasks:** projects with budgets, work orders with a target quantity, standard hours and quality target, and tasks assigned to employees or contractor workers. Work is logged as hours, output and rejected output, and only counts once someone who neither did nor recorded it verifies it. A completed task is verified the same way, or sent back.
- **Productivity:** efficiency (earned hours at each work order's standard rate over hours worked), first-pass quality, units per hour and labor cost per unit, by department, work order, project or person and by month. Labor cost comes from each employee's contract and each contractor agreement; cost by person is shown only with payroll access.
- **Performance evaluation:** a KPI and competency library, evaluation cycles, reviews with KPIs measured from attendance, punctuality, verified work, quality and training hours, employee self-assessment, a reviewer's scores and comments, a weighted overall score and rating, acknowledgement by the employee, improvement plans, and promotion recommendations that HR accepts or rejects (neither the employee nor the reviewer can decide them).
- **Contractor management:** contractors, agreements paid per worker-day, hour, unit or month (with worker limits, value caps and expiry warnings), contractor workers with encrypted ID numbers, site access that needs a safety induction and ends with the agreement, a gate log for check-in and check-out that refuses anyone without valid access, payments calculated from the gate log or verified work and approved by someone other than the calculator, and contractor evaluations.
- **Self-service, notifications** (real-time over WebSocket), **dashboard, reports** (with printable payslips), and **encrypted backups**.
- **Export:** every table with an Export button saves as an Excel workbook (.xlsx), a PDF table (A4 landscape, paginated, header repeated) or CSV. The files are built in the browser with no extra package, so export works offline.
- **Two-step sign-in (optional, per user):** time-based one-time codes (RFC 6238) from any standard authenticator app, which needs no network. Each user turns it on from the account menu by scanning a QR code (drawn in the browser) or typing the key, and gets 10 one-time recovery codes. Details below.
- **Dark mode:** a sun/moon button in the top bar switches between light and dark; "Colors: follow the system" in the account menu goes back to the operating system's setting. The choice is kept per browser. Printouts are always black on white.

## Two-step sign-in

- **Turning it on:** account menu (top right), then "Two-step sign-in", then "Turn on". Confirm the password, scan the QR code with the authenticator app (or type the key by hand), and enter the 6-digit code. Save the recovery codes: they are shown once. Turning it on signs out the account's other sessions.
- **Signing in:** username and password first, then the current code. "Use a recovery code" accepts one of the recovery codes instead; each works once.
- **Rules:**
  - a code is accepted once, within 30 seconds either side of the server's time
  - five wrong codes end the sign-in attempt, and wrong codes count toward the same account lock as wrong passwords
  - the shared secret is stored encrypted with the data key, and recovery codes only as hashes
- **Turning it off or new recovery codes:** from the same dialog, with the password and a current code (or a recovery code).
- **Lost phone and recovery codes:** a user administrator opens the user under System Administration and clicks "Reset two-step sign-in". This turns it off and ends that user's sessions. Administrators cannot reset their own. The reset is in the audit log as MFA_RESET.
- **Phone clocks:** the server and the phone must agree on the time within about a minute. If codes are refused, check the time on both.

## First-time setup

Prerequisites: Node.js 12.22, Python 3.7, and MySQL 5.6.3+ (MariaDB 10.x also works for development).

Backend and frontend share one `node_modules` folder in the project root. All dependencies are listed in the root `package.json`. Run `npm install` only in the project root. Running it inside `backend` or `frontend` installs nothing, because their `package.json` files list no dependencies; their scripts load tools from `../node_modules`.

```powershell
npm install        # in the project root; installs for backend and frontend

cd backend
copy NUL .env      # optional; see "Configuration" below
npm run migrate    # creates the database named by DB_NAME and applies migrations/
npm run seed       # roles, permissions and the admin account
npm run seed -- --demo   # optional: demo company with 40 employees and 90 days of data

cd ..\frontend
npm run build      # writes frontend/out, which the backend serves

cd ..\backend
npm run build
npm start          # http://localhost:3000
```

In another window, run `scripts\start-ai.ps1` to start the AI engine. The rest of the system works without it; AI pages show a "not running" message.

The seed creates the system administrator. Its sign-in name comes from `ILWMS_ADMIN_USERNAME` (default `admin`). The seed prints a temporary password, or you can set one in advance with `ILWMS_ADMIN_PASSWORD`, and it must be changed at first login. If the admin password is lost, run `npm run seed -- --reset-admin`.

### Using an existing database dump

`labor.sql` (not committed; it holds password hashes) is a full dump of the `labor` database, including the demo company. To load it on another server:

```powershell
mysql -uroot --default-character-set=utf8mb4 < labor.sql   # creates the database `labor` if it does not exist
```

Then set `DB_NAME=labor` in `backend/.env`. Also copy the `keys` folder from the original machine; without `data.key` the encrypted employee fields in the dump cannot be read.

**Demo accounts** (created with `--demo`; the password for all of them is `Demo-pass-2026`, or the value of `ILWMS_DEMO_PASSWORD`):

| User | Role |
|---|---|
| `hr.director` | HR director |
| `payroll.officer` | payroll officer |
| `finance.manager` | finance manager |
| `attendance.officer` | attendance officer |
| `prod.supervisor` | supervisor, limited to the PROD department |
| `auditor` | auditor |
| `employee` | employee (self-service only) |
| `recruiter` | recruitment officer |
| `training.manager` | training manager |
| `safety.officer` | safety officer |
| `project.manager` | project manager (projects, work orders, tasks) |
| `contractor.manager` | contractor manager |

On a database that already has the demo company, running `npm run seed -- --demo` again only adds what is missing: the recruitment, training and safety data with their three users, and the projects, performance and contractor data with `project.manager` and `contractor.manager`.

### Offline installation

Install once on a machine that has internet access. Then copy these folders to the offline server:

- `node_modules` (in the project root)
- `frontend/out`
- `ai-engine`

Alternatively, use `npm pack` or an internal npm mirror. The AI engine needs nothing beyond Python itself.

## Development

| Command (folder) | Purpose |
|---|---|
| `npm run dev` (backend) | API with ts-node on port 3000 |
| `npm run dev` (frontend) | Next dev server on port 3001; it proxies `/api` to port 3000 |
| `npm test` (backend) | payroll and attendance engine unit tests (Jest) |
| `npm run typecheck` (backend and frontend) | TypeScript checks |
| `node scripts/smoke-test.js` (backend) | end-to-end API checks against a running server with demo data |
| `python -m unittest test_models` (ai-engine) | AI model tests |

The same commands can be run from the project root: `npm run build` (frontend, then backend), `npm start`, `npm test`, `npm run typecheck`, `npm run migrate`, `npm run dev:backend` and `npm run dev:frontend`. Run commands that take extra arguments, such as `npm run seed -- --demo`, from the `backend` folder. With npm 6, extra arguments given at the root are not passed on to the script.

Migrations are checksum-locked. Never edit an applied file in `backend/migrations`; add a new numbered file instead.

## Configuration

Settings come from environment variables or `backend/.env`:

| Variable | Default |
|---|---|
| `PORT`, `HOST` | `3000`, `0.0.0.0` |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | `127.0.0.1`, `3306`, `root`, empty, `ilwms_db` (this install sets `labor` in `.env`) |
| `ILWMS_ADMIN_USERNAME` | `admin` (this install: `queen`) |
| `ILWMS_KEY_DIR` | `../keys` (holds `jwt.key`, `data.key`, `backup.key`) |
| `STORAGE_DIR` | `../storage` (backups are written here) |
| `AI_ENGINE_URL` | `http://127.0.0.1:5051` |
| `ACCESS_TOKEN_TTL_SEC`, `REFRESH_TOKEN_TTL_SEC` | `900`, `28800` |
| `MAX_FAILED_LOGINS`, `LOCKOUT_MINUTES` | `5`, `15` |
| `COOKIE_SECURE` | set to `true` when serving over HTTPS |
| `MYSQL_BIN_DIR` | folder holding `mysqldump` and `mysql`, if they are not on PATH |

**Protect the key directory.** Without `data.key`, encrypted employee fields cannot be read. Without `backup.key`, backups cannot be restored. Keep a copy of the keys somewhere separate from the backups.

## Backups

```powershell
scripts\backup.ps1                  # mysqldump -> gzip -> AES-256-GCM, then verify, then prune
scripts\backup.ps1 -Verify <file>   # full decrypt and integrity check
scripts\backup.ps1 -Restore <file>  # replaces the database; asks for confirmation
```

Backups are written to `storage/backups`, each with a `.sha256` file. Every run is recorded in `backup_logs` and appears under Administration → System. Daily backups are kept for 35 days, and the first backup of each month is kept permanently. To schedule the backup, use Windows Task Scheduler; the command is at the top of `scripts/backup.ps1`.

## Security notes on the required versions

The SRS fixes Node.js 12, Python 3.7 and MySQL 5.6. All three are past end of life and receive no security patches:

| Component | End of life |
|---|---|
| Node.js 12 | April 2022 |
| Python 3.7 | June 2023 |
| MySQL 5.6 | February 2021 |

Libraries are pinned to the last versions that support these runtimes. For example, Next.js 12.3 is the last release that runs on Node 12. As a result, `npm audit` reports known advisories that cannot be fixed without newer runtimes.

Mitigations:

- Keep the server on an isolated network.
- Expose only port 3000. The AI engine binds to localhost only.
- Put HTTPS in front of the app with a reverse proxy, and set `COOKIE_SECURE=true`.
- Plan an upgrade to supported runtimes; the code itself does not depend on old-runtime behavior.

The schema avoids features that MySQL 5.6.3 lacks: there are no JSON columns, no DATETIME defaults, and indexed text columns are at most 191 characters. It was developed and tested on MariaDB 10.4.
