import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';

const API = 'http://127.0.0.1:8080';
const PAGE_SIZE = 25;

function App() {
  const [hours, setHours] = useState(12);
  const [keywords, setKeywords] = useState('');
  const [location, setLocation] = useState('');
  const [pages, setPages] = useState(3);
  const [jobs, setJobs] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [selectedJob, setSelectedJob] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [resumeFile, setResumeFile] = useState(null);
  const [atsAnalysis, setAtsAnalysis] = useState(null);
  const [atsLoading, setAtsLoading] = useState(false);
  const [atsError, setAtsError] = useState('');
  const [freshJobIds, setFreshJobIds] = useState([]);
  const [backendLogs, setBackendLogs] = useState([]);
  const [processLogs, setProcessLogs] = useState([]);
  const [processStage, setProcessStage] = useState('ready');

  const loadJobs = useCallback(async () => {
    setError('');
    try {
      const response = await fetch(`${API}/api/jobs?hours=${hours}`);
      if (!response.ok) throw new Error(await response.text());
      setJobs(await response.json());
      setCurrentPage(1);
    } catch (caught) {
      setError(caught.message);
    }
  }, [hours]);

  useEffect(() => {
    loadJobs();
  }, [loadJobs]);

  useEffect(() => {
    let active = true;
    const loadLogs = async () => {
      try {
        const response = await fetch(`${API}/api/logs`);
        if (response.ok && active) setBackendLogs(await response.json());
      } catch {
        // Backend log polling is optional; process status remains available locally.
      }
    };
    loadLogs();
    const timer = window.setInterval(loadLogs, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    setCurrentPage(1);
  }, [search, hours]);

  const filteredJobs = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return jobs;
    return jobs.filter((job) =>
      [job.title, job.company_name, job.location, job.job_description]
        .some((value) => (value || '').toLowerCase().includes(query)),
    );
  }, [jobs, search]);

  const totalPages = Math.max(1, Math.ceil(filteredJobs.length / PAGE_SIZE));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const paginatedJobs = useMemo(() => {
    const start = (safeCurrentPage - 1) * PAGE_SIZE;
    return filteredJobs.slice(start, start + PAGE_SIZE);
  }, [filteredJobs, safeCurrentPage]);

  const atsScores = useMemo(() => new Map(
    (atsAnalysis?.jobs || []).map((job) => [job.job_id, job]),
  ), [atsAnalysis]);

  function addProcessLog(stage, message) {
    setProcessLogs((current) => [...current.slice(-19), {
      timestamp: new Date().toISOString(),
      stage,
      message,
    }]);
  }

  function logDetails(details) {
    if (!details || typeof details !== 'object') return '';
    if (details.job_count !== undefined) return ` · ${details.job_count} job(s)`;
    if (details.title) return ` · ${details.title}${details.job_id ? ` (${details.job_id})` : ''}`;
    if (details.job_id) return ` · ${details.job_id}`;
    if (details.characters !== undefined) return ` · ${details.characters} characters · ${details.skills || 0} skills`;
    if (details.filename) return ` · ${details.filename} · ${details.bytes || 0} bytes`;
    if (details.error) return ` · ${details.error}`;
    if (details.stderr) return ` · ${String(details.stderr).split('\n')[0].slice(0, 120)}`;
    return '';
  }

  async function collect() {
    setLoading(true);
    setError('');
    setProcessStage('collection');
    addProcessLog('collection', 'Starting fresh job collection...');
    try {
      const params = new URLSearchParams({
        hours: String(hours),
        keywords,
        location,
        pages: String(pages),
      });
      const response = await fetch(`${API}/api/jobs/collect?${params}`, { method: 'POST' });
      if (!response.ok) throw new Error(await response.text());
      const collectedJobs = await response.json();
      addProcessLog('collection', `Collected ${collectedJobs.length} fresh job(s).`);
      addProcessLog('database', 'Fresh jobs were committed to MySQL.');
      setJobs(collectedJobs);
      setFreshJobIds(collectedJobs.map((job) => job.job_id));
      setCurrentPage(1);
      if (resumeFile) {
        setProcessStage('ats');
        addProcessLog('ats', 'Starting ATS analysis for fresh jobs...');
        await analyzeResume(collectedJobs.map((job) => job.job_id));
      } else {
        setAtsError('Resume not selected. Upload a resume, then collect jobs again to run ATS.');
      }
    } catch (caught) {
      setError(caught.message);
    } finally {
      setLoading(false);
      setProcessStage('ready');
    }

  }

  function downloadJson() {
    setError('');
    try {
      const blob = new Blob([JSON.stringify(filteredJobs, null, 2)], {
        type: 'application/json',
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const queryPart = search.trim()
        ? `-${search.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
        : '';
      link.download = `catch-a-job-${hours}h${queryPart}-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (caught) {
      setError(caught.message);
    }
  }

  async function analyzeResume(jobIdsOverride) {
    if (!resumeFile) {
      setAtsError('Choose a PDF, DOCX, or TXT resume first.');
      return;
    }
    const jobIds = jobIdsOverride || freshJobIds;
    if (!jobIds.length) {
      setAtsError('Collect fresh jobs first. ATS analysis only scores the newest collection.');
      return;
    }
    setAtsLoading(true);
    setProcessStage('ats');
    setAtsError('');
    try {
      const response = await fetch(`${API}/api/resume/analyze`, {
        method: 'POST',
        headers: {
          'content-type': resumeFile.type || 'application/octet-stream',
          'x-filename': resumeFile.name,
          'x-job-ids': JSON.stringify(jobIds),
        },
        body: resumeFile,
      });
      if (!response.ok) throw new Error(await response.text());
      setAtsAnalysis(await response.json());
      addProcessLog('ats', `ATS completed for ${jobIds.length} fresh job(s).`);
      addProcessLog('database', 'ATS scores were committed to MySQL.');
    } catch (caught) {
      setAtsError(caught.message);
    } finally {
      setAtsLoading(false);
    }
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#"><span>CA</span> Catch-A-Job</a>
      </header>
      <section className="hero">
        <div>
          <p className="eyebrow">MySQL-powered job discovery</p>
          <h1>Find the right role before everyone else.</h1>
          <p>Collect fresh LinkedIn listings, keep every result in your database, and search the opportunities that matter.</p>
        </div>
        <div className="stat-card"><strong>{jobs.length}</strong><span>jobs in this view</span></div>
      </section>
      <section className="collector">
        <div className="collector-copy"><h2>Collect fresh jobs</h2><p>Run the browser collector with your search terms.</p></div>
        <label>Keywords<input value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="e.g. software engineer" /></label>
        <label>Location<input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="e.g. India" /></label>
        <label>Posted within<select value={hours} onChange={(e) => setHours(Number(e.target.value))}><option value="12">12 hours</option><option value="24">24 hours</option><option value="48">48 hours</option><option value="168">7 days</option></select></label>
        <label>Collection pages<select value={pages} onChange={(e) => setPages(Number(e.target.value))}>{Array.from({ length: 10 }, (_, index) => index + 1).map((page) => <option key={page} value={page}>{page} page{page === 1 ? '' : 's'} · {page * PAGE_SIZE} jobs</option>)}</select></label>
        <label>Resume<input type="file" accept=".pdf,.docx,.txt,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain" onChange={(e) => setResumeFile(e.target.files?.[0] || null)} /></label>
        <button className="primary" onClick={collect} disabled={loading}>{loading ? 'Collecting…' : 'Collect jobs'}</button>
      </section>
      <section className="process-panel">
        <div><p className="eyebrow">Current process</p><h2>{processStage === 'collection' ? 'Collecting fresh jobs...' : processStage === 'ats' ? 'Running ATS analysis...' : 'Ready'}</h2></div>
        <div className="process-list">
          {[...processLogs.slice(-6), ...backendLogs.slice(-6)].map((entry, index) => (
            <p key={`${entry.timestamp}-${index}`}><strong>{entry.stage}</strong><span>{entry.message}{logDetails(entry.details)}</span><time>{new Date(entry.timestamp).toLocaleTimeString()}</time></p>
          ))}
        </div>
      </section>
      {atsAnalysis && (
        <section className="ats-results">
          <div><h2>Best ATS matches</h2><p>Top 10 displayed from the newest collection · AI review applies only to local ATS scores ≥ {atsAnalysis.ai_threshold || 85}% · {atsAnalysis.resume.ats_compatibility_score}% resume ATS compatibility · {atsAnalysis.jobs.length} jobs scored · {atsAnalysis.resume.detected_skills.length} skills detected.</p></div>
          <div className="ats-list">
            {atsAnalysis.jobs.slice(0, 10).map((job) => (
              <article key={job.job_id}>
                <div><strong>{job.overall_score}%</strong><span>overall</span></div>
                <div><h3>{job.title || 'Untitled job'}</h3><p>{job.company_name}{job.location ? ` · ${job.location}` : ''}</p></div>
                <div className="ats-metrics"><span>Keywords {job.exact_keyword_score}%</span><span>Skills {job.skills_score}%</span><span>Semantic {job.semantic_score}%</span></div>
                {job.ai_summary && <p className="ai-summary">{job.ai_summary}</p>}
                {job.missing_skills.length > 0 && <p className="missing-skills">Missing: {job.missing_skills.slice(0, 8).join(', ')}</p>}
              </article>
            ))}
          </div>
        </section>
      )}
      {error && <p className="error">{error}</p>}
      {atsError && <p className="error">{atsError}</p>}
      <section className="toolbar">
        <div><h2>Latest opportunities</h2><p>{filteredJobs.length} of {jobs.length} jobs shown · 25 jobs per page</p></div>
        <div className="toolbar-actions">
          <label className="search"><span>Search</span><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Title, company, location, skills…" /></label>
          <button className="primary" onClick={downloadJson} disabled={!filteredJobs.length}>Download filtered JSON</button>
        </div>
      </section>
      <div className="jobs">
        {paginatedJobs.map((job) => (
          <article className="job-card" key={job.job_id} onClick={() => setSelectedJob(job)}>
            <div className="company-mark">{(job.company_name || 'C').charAt(0).toUpperCase()}</div>
            <div className="job-content">
              <h3>{job.title || 'Untitled job'}</h3>
              {atsScores.get(job.job_id) && <span className="score-badge">{atsScores.get(job.job_id).overall_score}% ATS match</span>}
              <p className="company">{job.company_name || 'Unknown company'}{job.location ? ` · ${job.location}` : ''}</p>
              {job.reposted && <span className="reposted-badge">Reposted</span>}
              <p className="description">{job.job_description || 'Description unavailable'}</p>
              <div className="card-footer"><span>{job.posted_at ? new Date(job.posted_at).toLocaleDateString() : 'Posted date unavailable'}</span><button onClick={(e) => { e.stopPropagation(); setSelectedJob(job); }}>View details</button></div>
            </div>
          </article>
        ))}
      </div>
      {!filteredJobs.length && <div className="empty"><h2>No jobs found</h2><p>Try another search or collect fresh listings.</p></div>}
      {filteredJobs.length > 0 && <nav className="pagination" aria-label="Job pages">
        <p>Showing {((safeCurrentPage - 1) * PAGE_SIZE) + 1}-{Math.min(safeCurrentPage * PAGE_SIZE, filteredJobs.length)} of {filteredJobs.length}</p>
        <div>
          <button onClick={() => setCurrentPage(1)} disabled={safeCurrentPage === 1}>First</button>
          <button onClick={() => setCurrentPage(Math.max(1, safeCurrentPage - 1))} disabled={safeCurrentPage === 1}>Previous</button>
          <span>Page {safeCurrentPage} of {totalPages}</span>
          <button onClick={() => setCurrentPage(Math.min(totalPages, safeCurrentPage + 1))} disabled={safeCurrentPage === totalPages}>Next</button>
          <button onClick={() => setCurrentPage(totalPages)} disabled={safeCurrentPage === totalPages}>Last</button>
        </div>
      </nav>}
      {selectedJob && <div className="modal-backdrop" onClick={() => setSelectedJob(null)}><section className="detail" onClick={(e) => e.stopPropagation()}><button className="close" onClick={() => setSelectedJob(null)}>×</button><p className="eyebrow">{selectedJob.company_name}</p><h2>{selectedJob.title || 'Untitled job'}</h2>{selectedJob.reposted && <span className="reposted-badge">Reposted</span>}<p className="detail-location">{selectedJob.location || 'Location unavailable'} · {selectedJob.posted_at ? new Date(selectedJob.posted_at).toLocaleString() : 'Date unavailable'}</p>{atsScores.get(selectedJob.job_id) && <div className="detail-ats"><strong>{atsScores.get(selectedJob.job_id).overall_score}% ATS match</strong><span>Keywords {atsScores.get(selectedJob.job_id).exact_keyword_score}% · Skills {atsScores.get(selectedJob.job_id).skills_score}% · Semantic {atsScores.get(selectedJob.job_id).semantic_score}%</span>{atsScores.get(selectedJob.job_id).ai_summary && <p>{atsScores.get(selectedJob.job_id).ai_summary}</p>}</div>}<div className="detail-description">{selectedJob.job_description || 'Description unavailable'}</div><a className="primary link" href={selectedJob.job_url} target="_blank" rel="noreferrer">Open on LinkedIn</a></section></div>}
    </main>
  );
}

createRoot(document.getElementById('root')).render(<App />);
