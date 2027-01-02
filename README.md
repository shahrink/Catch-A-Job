# Catch-A-Job

A Rust/Axum API and React UI for collecting LinkedIn job listings using a
locally authenticated Chromium/Playwright browser profile.

> LinkedIn terms and anti-automation controls apply. Use only an account you
> are authorized to use and a data source permitted by LinkedIn. This project
> does not store LinkedIn passwords; authentication remains in a local browser
> profile.

## Expected layout

- `backend/`: Rust/Axum API.
- `browser/`: Playwright collector invoked by the Rust backend.
- `frontend/`: React/Vite UI.
- `data/`: optional legacy JSON migration folder; no longer created by collections.

## Setup

1. Install Rust/Cargo, Node 24+, and Chromium.
2. Install frontend and collector dependencies:

   ```powershell
   cd browser
   npm install
   npx playwright install chromium
   cd ../frontend
   npm install
   cd ../ats
   npm install
   ```

3. Create a LinkedIn login profile once:

   ```powershell
   cd browser
   npm run login
   node collector.js --hours 12 --keywords "software engineer" --location "India" --limit 125 --pages 5 --delay 60 --offsetdelay 10
   ```

   Sign in in the headed Chromium window, complete any security challenge,
   then close the browser. The profile is stored in `browser/profile` and is ignored by Git.

4. Create the MySQL database and schema:

   ```sql
   CREATE DATABASE catch_a_job CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
   ```

   The backend creates the `jobs` table automatically. To keep your MySQL
   credentials in a file, copy the example `.env` from the project root:

   ```powershell
   Copy-Item .env.example .env
   ```

   Edit `.env` if your credentials differ from the default. The backend loads
   `.env` automatically when it starts, so you do not need to set
   `$env:MYSQL_URL` in every PowerShell session. A session or command-line
   `MYSQL_URL` still overrides the value in `.env`.

   ATS analysis also supports:

   ```env
   OLLAMA_URL=http://127.0.0.1:11434
   OLLAMA_MODEL=qwen3.5:9b
   ATS_PROVIDER=external
   ATS_AI_THRESHOLD=85
   ATS_AI_BATCH_EXTERNAL=5
   ATS_AI_BATCH_OLLAMA=3
   GEMINI_API_KEY=
   EXTERNAL_AI_API_KEY=
   EXTERNAL_AI_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
   EXTERNAL_AI_MODEL=gemini-helium
   ```

   For Gemini, set `GEMINI_API_KEY` and use the Gemini OpenAI-compatible base
   URL shown above. `EXTERNAL_AI_API_KEY` can be omitted if `OPENAI_API_KEY`
   is set for another OpenAI-compatible provider. The external provider uses
   `/chat/completions`.
   `ATS_PROVIDER=external` selects external AI internally; otherwise the UI
   uses Ollama. The provider is intentionally not shown in the frontend.
   `ATS_AI_THRESHOLD=85` means only locally scored jobs with overall ATS
   score 85% or higher receive AI review. All fresh jobs still receive local
   scoring.
   `ATS_AI_BATCH_EXTERNAL=5` sends up to 5 eligible jobs per Gemini/external
   request. `ATS_AI_BATCH_OLLAMA=3` sends up to 3 eligible jobs per local
   Ollama/Qwen request.

   Existing `data/jobs*.json` archives are imported into MySQL when the backend
   starts. New frontend collections are upserted into MySQL. The frontend
   downloads the currently filtered job list as JSON; no JSON file is created
   by a frontend collection. Jobs explicitly labeled `Reposted` by LinkedIn
   are stored with `reposted=true` and shown with a Reposted badge.

5. Start the backend:

   ```powershell
   cd backend
   cargo run
   ```

6. Start the frontend:

   ```powershell
   cd frontend
   npm run dev
   ```

The backend defaults to `http://127.0.0.1:8080`; the Vite UI defaults to
`http://127.0.0.1:5173`.

## API

- `GET /api/jobs?hours=12` — read matching jobs from MySQL.
- `GET /api/jobs.json` — download all jobs from MySQL as JSON.
- `POST /api/jobs/collect?hours=12&keywords=...&location=...&pages=10` — run the collector for 10 pages (250 jobs).
- `POST /api/resume/analyze?provider=ollama` — upload a PDF/DOCX/TXT resume as the raw request body with `X-Filename` and `X-Job-Ids`, score only the fresh job IDs from the newest collection, and review the top 10 with Ollama/Qwen.
- `POST /api/resume/analyze?provider=external` — use the same fresh-job ATS analysis with an OpenAI-compatible external AI provider for top-job explanations.
- `GET /api/health`.

The collector can also be run directly from the `browser` directory:

```powershell
npm run collect -- --hours 24 --keywords "software engineer" --location "India" --limit 25
```

Direct runs print the collected array to stdout. Frontend API collections
store jobs in MySQL. The frontend downloads the currently filtered job list
as JSON and displays 25 jobs per page with first/previous/next/last navigation.
