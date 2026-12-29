import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const API = 'http://127.0.0.1:8080';

function App() {
  const [hours, setHours] = useState(12);
  const [keywords, setKeywords] = useState('');
  const [location, setLocation] = useState('');
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const loadJobs = useCallback(async () => {
    setError('');
    try {
      const response = await fetch(`${API}/api/jobs?hours=${hours}`);
      if (!response.ok) throw new Error(await response.text());
      setJobs(await response.json());
    } catch (caught) {
      setError(caught.message);
    }
  }, [hours]);

  useEffect(() => {
    loadJobs();
  }, [loadJobs]);

  async function collect() {
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams({ hours: String(hours), keywords, location });
      const response = await fetch(`${API}/api/jobs/collect?${params}`, { method: 'POST' });
      if (!response.ok) throw new Error(await response.text());
      setJobs(await response.json());
    } catch (caught) {
      setError(caught.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <main>
      <h1>Catch-A-Job</h1>
      <section className="filters">
        <label>
          Keywords
          <input value={keywords} onChange={(event) => setKeywords(event.target.value)} />
        </label>
        <label>
          Location
          <input value={location} onChange={(event) => setLocation(event.target.value)} />
        </label>
        <label>
          Posted within
          <select value={hours} onChange={(event) => setHours(Number(event.target.value))}>
            <option value="12">Latest 12 hours</option>
            <option value="24">Latest 24 hours</option>
            <option value="48">Latest 48 hours</option>
          </select>
        </label>
        <button onClick={collect} disabled={loading}>
          {loading ? 'Collecting…' : 'Collect jobs'}
        </button>
        <a className="download" href={`${API}/api/jobs.json`} target="_blank" rel="noreferrer">
          Download JSON
        </a>
      </section>
      {error && <p className="error">{error}</p>}
      <p>{jobs.length} jobs</p>
      <div className="jobs">
        {jobs.map((job) => (
          <article key={job.job_id}>
            <h2>{job.title || 'Untitled job'}</h2>
            <p>{job.company_name || 'Unknown company'}{job.location ? ` · ${job.location}` : ''}</p>
            <p className="meta">Job ID: {job.job_id}</p>
            {job.posted_at && <p className="meta">Posted: {new Date(job.posted_at).toLocaleString()}</p>}
            <a href={job.job_url} target="_blank" rel="noreferrer">Open LinkedIn job</a>
            <details>
              <summary>Description</summary>
              <p>{job.job_description || 'Description unavailable'}</p>
            </details>
          </article>
        ))}
      </div>
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
