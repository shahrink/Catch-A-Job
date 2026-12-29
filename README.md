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
- `data/jobs.json`: collected output.

## Setup

1. Install Rust/Cargo, Node 24+, and Chromium.
2. Install frontend and collector dependencies:

   ```powershell
   cd browser
   npm install
   npx playwright install chromium
   cd ../frontend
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

4. Start the backend:

   ```powershell
   cd backend
   cargo run
   ```

5. Start the frontend:

   ```powershell
   cd frontend
   npm run dev
   ```

The backend defaults to `http://127.0.0.1:8080`; the Vite UI defaults to
`http://127.0.0.1:5173`.

## API

- `GET /api/jobs?hours=12` — read matching jobs from `data/jobs.json`.
- `GET /api/jobs.json` — download the most recently collected raw JSON array.
- `POST /api/jobs/collect?hours=12&keywords=...&location=...` — run the collector.
- `GET /api/health`.

The collector can also be run directly from the `browser` directory:

```powershell
npm run collect -- --hours 24 --keywords "software engineer" --location "India" --limit 25
```

Direct runs write the collected array to `data/jobs.json` and also print it to stdout.
Each run also creates a timestamped archive such as `data/jobs-20261224T093725668Z.json`.
`data/jobs.json` is kept as the latest run for existing API/UI compatibility.
