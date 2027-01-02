# Catch-A-Job

A Rust/Axum API and React/Vite UI for collecting LinkedIn job listings with a
locally authenticated Chromium/Playwright browser profile.

The project now also:

- Uploads a resume in the **Collect fresh jobs** section.
- Collects fresh LinkedIn jobs.
- Automatically runs ATS analysis after collection when a resume is selected.
- Scores every fresh job locally.
- Sends only locally scored jobs at or above the configured AI threshold to
  Gemini/Ollama for deeper review.
- Saves ATS scores to MySQL.
- Shows the current collection/ATS/database process in the frontend.
- Provides structured backend logs through `/api/logs`.

> LinkedIn terms and anti-automation controls apply. Use only an account you
> are authorized to use and data sources permitted by LinkedIn. This project
> does not store LinkedIn passwords; authentication remains in a local browser
> profile.

## Project layout

- `backend/`: Rust/Axum API, MySQL schema, ATS database persistence, logging.
- `browser/`: Playwright collector invoked by the Rust backend.
- `frontend/`: React/Vite UI.
- `ats/`: Node.js resume extraction and ATS scoring/analyzer.
- `data/`: optional legacy JSON migration folder.

## Requirements

- Rust/Cargo
- Node.js 24+
- Chromium
- MySQL
- Ollama optionally for local AI review
- Gemini API key optionally for external AI review

## Setup

### 1. Install dependencies

```powershell
cd D:\develop\Catch-A-Job\browser
npm install
npx playwright install chromium

cd ..\frontend
npm install

cd ..\ats
npm install
```

### 2. Create the LinkedIn login profile

```powershell
cd D:\develop\Catch-A-Job\browser
npm run login
```

Sign in in the headed Chromium window, complete any security challenge, then
close the browser. The profile is stored in `browser/profile` and ignored by
Git.

### 3. Create MySQL database

```sql
CREATE DATABASE catch_a_job
CHARACTER SET utf8mb4
COLLATE utf8mb4_unicode_ci;
```

The backend creates/updates the `jobs` and `ats_scores` tables automatically.

### 4. Configure `.env`

The project root `.env` is loaded by the Rust backend. The current supported
variables are:

```env
# MySQL
MYSQL_URL=mysql://root:password@127.0.0.1:3306/catch_a_job

# Browser collector
PAGE_DELAY_SECONDS=60
HEADED=0

# Internal ATS AI provider: ollama or external
ATS_PROVIDER=external

# Only locally scored jobs at or above this score receive AI review
ATS_AI_THRESHOLD=85

# External/Gemini batch size
ATS_AI_BATCH_EXTERNAL=5

# Ollama/Qwen batch size
ATS_AI_BATCH_OLLAMA=3

# Local Ollama
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_MODEL=qwen3.5:9b

# Gemini via OpenAI-compatible endpoint
GEMINI_API_KEY=
EXTERNAL_AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
EXTERNAL_AI_MODEL=gemini-helium

# Alternative OpenAI-compatible provider keys
EXTERNAL_AI_API_KEY=
OPENAI_API_KEY=
```

#### Gemini

For Gemini:

```env
ATS_PROVIDER=external
GEMINI_API_KEY=your_gemini_api_key
EXTERNAL_AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
EXTERNAL_AI_MODEL=gemini-helium
```

Paste the real key directly after `GEMINI_API_KEY=` without quotes.

The external provider uses:

```text
Authorization: Bearer <GEMINI_API_KEY>
POST https://generativelanguage.googleapis.com/v1beta/openai/chat/completions
```

If your Gemini project does not have access to `gemini-helium`, set
`EXTERNAL_AI_MODEL` to another current Gemini model available to your project.

#### Ollama/Qwen

For local AI review:

```env
ATS_PROVIDER=ollama
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_MODEL=qwen3.5:9b
```

Start Ollama:

```powershell
ollama run qwen3.5:9b
```

#### Another OpenAI-compatible provider

```env
ATS_PROVIDER=external
EXTERNAL_AI_API_KEY=your_key
EXTERNAL_AI_BASE_URL=https://api.openai.com/v1
EXTERNAL_AI_MODEL=gpt-4o-mini
```

`OPENAI_API_KEY` is also accepted as an alternative key.

### 5. Start backend

```powershell
cd D:\develop\Catch-A-Job\backend
cargo run
```

Backend:

```text
http://127.0.0.1:8080
```

### 6. Start frontend

```powershell
cd D:\develop\Catch-A-Job\frontend
npm run dev
```

Frontend:

```text
http://localhost:5173
```

## Main frontend workflow

1. Open the frontend.
2. In **Collect fresh jobs**:
   - Enter keywords.
   - Enter location.
   - Select posted time.
   - Select collection pages.
   - Upload a PDF, DOCX, or TXT resume.
3. Click **Collect jobs**.
4. The browser collector collects fresh LinkedIn jobs.
5. Fresh jobs are upserted into MySQL.
6. If a resume was selected, ATS automatically starts.
7. ATS extracts resume text and scores every fresh job locally.
8. Jobs with local overall score at or above `ATS_AI_THRESHOLD` receive deeper
   Gemini/Ollama review.
9. AI review is sent in batches:
   - External/Gemini: up to 5 jobs per request.
   - Ollama/Qwen: up to 3 jobs per request.
10. ATS rows are saved/updated in MySQL.
11. **Best ATS matches** displays the top 10.
12. Existing job cards show ATS badges for fresh jobs.
13. Job detail modal shows ATS breakdown and AI summary.

If no resume is selected, collection succeeds and ATS is not run.

## ATS scoring

Every fresh job receives local ATS scoring:

- Exact keyword match
- Canonical skill/alias match
- Job title similarity
- TF-IDF semantic similarity
- Experience-year match
- Degree requirement match
- Resume ATS compatibility

The local overall score uses:

- Skills: 45%
- Keywords: 15%
- Title: 10%
- Semantic: 10%
- Experience: 10%
- ATS compatibility: 10%

Score parts that cannot be measured are excluded rather than counted as zero.

AI review is only applied to jobs with local overall score at or above
`ATS_AI_THRESHOLD`.

The default threshold is 85:

```env
ATS_AI_THRESHOLD=85
```

If 25 jobs are collected and only 2 score 85% or higher, Gemini receives only
one batch request containing 2 jobs. If 25 jobs reach 85%, Gemini receives
5 requests with 5 jobs per request.

## Resume ATS compatibility

The analyzer checks:

- Text extractability
- Standard resume section headings
- Summary/profile
- Experience
- Education
- Skills
- Projects
- Certifications
- Email
- Phone
- Bullet formatting
- Short-line ratio
- Replacement/null characters

PDF extraction preserves line breaks and headings. Scanned/image-only PDFs may
not contain extractable text; use a text-based PDF, DOCX, or TXT.

## Database

### `jobs`

Stores collected job details:

- `job_id`
- `title`
- `job_description`
- `job_url`
- `posted_at`
- `company_name`
- `location`
- `reposted`
- collected/updated timestamps

### `ats_scores`

Stores ATS results:

- `job_id`
- `resume_fingerprint`
- overall score
- keyword score
- skills score
- title score
- semantic score
- experience score
- ATS compatibility score
- AI score
- AI summary
- AI suggestions JSON
- matched skills JSON
- missing skills JSON
- matched keywords JSON
- AI reviewed status
- internal provider
- created/updated timestamps

The unique key is:

```text
(job_id, resume_fingerprint)
```

The resume fingerprint is a SHA-256 hash of extracted resume text.

Running ATS again for the same resume/job updates the existing row instead of
creating duplicates.

## Logging and frontend process status

The frontend shows a **Current process** panel below **Collect fresh jobs**.

It displays:

- Current stage:
  - Collecting fresh jobs
  - Running ATS analysis
  - Ready
- Collection job count
- Resume filename/byte count
- Fresh job ID validation
- Local ATS completion
- AI batch start/completion
- AI eligible job count
- Database commit/save completion
- Errors
- Timestamp

The backend stores the latest 500 structured logs in memory and exposes:

```text
GET /api/logs
```

The frontend polls this endpoint every 1.5 seconds.

Backend terminal logs are timestamped JSON:

```json
{
  "timestamp": "2027-01-02T...",
  "level": "info",
  "stage": "ats",
  "message": "ATS analysis completed",
  "details": {
    "job_count": 25,
    "ai_eligible_count": 2,
    "ai_threshold": 85
  }
}
```

ATS Node stderr logs are parsed by the backend and displayed in the frontend
process panel.

## API

- `GET /api/health` — backend/MySQL health.
- `GET /api/jobs?hours=12` — jobs posted within the selected hour range.
- `GET /api/jobs.json` — all jobs from MySQL.
- `POST /api/jobs/collect?hours=12&keywords=...&location=...&pages=10`
  - Run collector.
  - Upsert fresh jobs into MySQL.
  - Return fresh collected jobs.
- `POST /api/resume/analyze`
  - Raw resume file request body.
  - `X-Filename` header.
  - `X-Job-Ids` JSON array header.
  - Scores only the latest successful collection IDs.
  - Uses internal `ATS_PROVIDER` unless `provider=` is explicitly provided.
- `POST /api/resume/analyze?provider=ollama`
  - Explicit local Ollama/Qwen provider.
- `POST /api/resume/analyze?provider=external`
  - Explicit external/Gemini provider.
- `GET /api/logs` — latest structured backend logs.

### Fresh-job enforcement

The backend tracks the latest successful collection IDs in memory.

`X-Job-Ids` must:

- Be a JSON array.
- Contain at least one ID.
- Contain no more than 500 IDs.
- Contain only IDs from the latest successful collection.

An old MySQL job ID is rejected even if it is sent directly to the API.

After backend restart, collect fresh jobs again because latest collection IDs
are in-memory.

## Direct collector

```powershell
cd D:\develop\Catch-A-Job\browser
npm run collect -- --hours 24 --keywords "software engineer" --location "India" --limit 25
```

Direct runs print collected JSON to stdout.

## Direct ATS test

Create sample files and run:

```powershell
cd D:\develop\Catch-A-Job
node ats/ats.js analyze --file ats/test-resume.txt --jobs ats/test-jobs.json --provider external --threshold 85
```

The analyzer prints JSON to stdout and structured progress logs to stderr.

## Test frontend flow

1. Start MySQL.
2. Start backend:

   ```powershell
   cd D:\develop\Catch-A-Job\backend
   cargo run
   ```

3. Start frontend:

   ```powershell
   cd D:\develop\Catch-A-Job\frontend
   npm run dev
   ```

4. Open `http://localhost:5173`.
5. Upload resume.
6. Collect fresh jobs.
7. Confirm:
   - Current process panel updates.
   - Fresh job count appears.
   - Local ATS scores every fresh job.
   - Only ≥85% jobs receive AI review.
   - Top 10 ATS matches appear.
   - Job cards show score badges.
   - Job detail modal shows breakdown.

## Test database persistence

```sql
SELECT
  job_id,
  resume_fingerprint,
  overall_score,
  exact_keyword_score,
  skills_score,
  semantic_score,
  ai_score,
  provider,
  updated_at
FROM ats_scores
ORDER BY updated_at DESC
LIMIT 20;
```

Check:

- Fresh collection job IDs appear.
- Old IDs do not appear.
- `resume_fingerprint` is 64 characters.
- Scores are between 0 and 100.
- `provider` is `ollama` or `external`.

## Test logs

```powershell
$logs = Invoke-RestMethod http://127.0.0.1:8080/api/logs
$logs | Select-Object -Last 30 timestamp, level, stage, message, details
```

Filter AI logs:

```powershell
$logs | Where-Object stage -in @('resume','ats','ai_review','database')
```

## Build validation

```powershell
cd D:\develop\Catch-A-Job\backend
cargo check

cd ..\frontend
npm run build

cd ..\ats
node --check ats.js
```
