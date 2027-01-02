use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{mysql::MySqlPoolOptions, FromRow, MySql, MySqlPool, QueryBuilder};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
};
use tower_http::cors::{Any, CorsLayer};

#[derive(Clone, Debug, Deserialize, Serialize, FromRow)]
struct Job {
    job_id: String,
    #[serde(default)]
    title: Option<String>,
    job_description: String,
    job_url: String,
    posted_at: Option<DateTime<Utc>>,
    company_name: String,
    #[serde(default)]
    location: Option<String>,
    #[serde(default)]
    reposted: bool,
}

#[derive(Default, Deserialize)]
struct CollectQuery {
    hours: Option<u32>,
    keywords: Option<String>,
    location: Option<String>,
    pages: Option<u32>,
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

#[derive(Clone)]
struct AppState {
    pool: MySqlPool,
    fresh_job_ids: Arc<Mutex<HashSet<String>>>,
    logs: Arc<Mutex<Vec<LogEntry>>>,
}

#[derive(Clone, Serialize)]
struct LogEntry {
    timestamp: DateTime<Utc>,
    level: String,
    stage: String,
    message: String,
    details: serde_json::Value,
}

#[derive(Serialize)]
struct AtsJob {
    job_id: String,
    title: Option<String>,
    job_description: String,
    job_url: String,
    posted_at: Option<DateTime<Utc>>,
    company_name: String,
    location: Option<String>,
}

fn project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("backend parent")
        .to_path_buf()
}

fn log_event(state: &AppState, level: &str, stage: &str, message: &str, details: serde_json::Value) {
    let entry = LogEntry {
        timestamp: Utc::now(),
        level: level.to_string(),
        stage: stage.to_string(),
        message: message.to_string(),
        details,
    };
    println!("{}", serde_json::to_string(&entry).unwrap_or_else(|_| message.to_string()));
    let mut logs = state.logs.lock().expect("log lock poisoned");
    logs.push(entry);
    if logs.len() > 500 {
        let excess = logs.len() - 500;
        logs.drain(0..excess);
    }

}

fn log_process_output(state: &AppState, default_stage: &str, stderr: &str) {
    for line in stderr.lines().filter(|line| !line.trim().is_empty()).take(100) {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
            let stage = value.get("stage").and_then(|value| value.as_str()).unwrap_or(default_stage);
            let message = value.get("message").and_then(|value| value.as_str()).unwrap_or(line);
            let level = value.get("level").and_then(|value| value.as_str()).unwrap_or("info");
            let details = value.get("details").cloned().unwrap_or(serde_json::json!({}));
            log_event(state, level, stage, message, details);
        } else {
            log_event(state, "info", default_stage, line, serde_json::json!({}));
        }
    }
}

async fn logs(State(state): State<AppState>) -> Response {
    let entries = state.logs.lock().expect("log lock poisoned").clone();
    Json(entries).into_response()
}

async fn initialize_database(pool: &MySqlPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS jobs (
            job_id VARCHAR(255) PRIMARY KEY,
            title TEXT NULL,
            job_description LONGTEXT NOT NULL,
            job_url VARCHAR(2048) NOT NULL,
            posted_at DATETIME(3) NULL,
            company_name VARCHAR(512) NOT NULL,
            location VARCHAR(512) NULL,
            reposted BOOLEAN NOT NULL DEFAULT FALSE,
            collected_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"#,
    )
    .execute(pool)
    .await?;
    let reposted_column_exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'jobs' AND COLUMN_NAME = 'reposted'",
    )
    .fetch_one(pool)
    .await?;
    if reposted_column_exists == 0 {
        sqlx::query("ALTER TABLE jobs ADD COLUMN reposted BOOLEAN NOT NULL DEFAULT FALSE")
            .execute(pool)
            .await?;
    }
    sqlx::query(
        r#"CREATE TABLE IF NOT EXISTS ats_scores (
            job_id VARCHAR(255) NOT NULL,
            resume_fingerprint VARCHAR(64) NOT NULL,
            overall_score SMALLINT NOT NULL,
            exact_keyword_score SMALLINT NOT NULL,
            skills_score SMALLINT NOT NULL,
            title_score SMALLINT NOT NULL,
            semantic_score SMALLINT NOT NULL,
            experience_score SMALLINT NOT NULL,
            ats_compatibility_score SMALLINT NOT NULL,
            ai_score SMALLINT NULL,
            ai_summary TEXT NULL,
            ai_suggestions JSON NULL,
            matched_skills JSON NULL,
            missing_skills JSON NULL,
            matched_keywords JSON NULL,
            ai_reviewed BOOLEAN NOT NULL DEFAULT FALSE,
            provider VARCHAR(32) NOT NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (job_id, resume_fingerprint),
            CONSTRAINT fk_ats_scores_job FOREIGN KEY (job_id) REFERENCES jobs(job_id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"#,
    )
    .execute(pool)
    .await?;
    Ok(())
}

async fn upsert_jobs(pool: &MySqlPool, jobs: &[Job]) -> Result<(), sqlx::Error> {
    let mut transaction = pool.begin().await?;
    for job in jobs {
        sqlx::query(
            r#"INSERT INTO jobs
            (job_id, title, job_description, job_url, posted_at, company_name, location, reposted)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
            title = VALUES(title),
            job_description = IF(VALUES(job_description) = '', jobs.job_description, VALUES(job_description)),
            job_url = VALUES(job_url),
            posted_at = VALUES(posted_at),
            company_name = VALUES(company_name),
            location = VALUES(location),
            reposted = VALUES(reposted)"#,
        )
        .bind(&job.job_id)
        .bind(&job.title)
        .bind(&job.job_description)
        .bind(&job.job_url)
        .bind(job.posted_at)
        .bind(&job.company_name)
        .bind(&job.location)
        .bind(job.reposted)
        .execute(&mut *transaction)
        .await?;
    }
    transaction.commit().await?;
    Ok(())
}

async fn migrate_json_files(pool: &MySqlPool) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = project_root().join("data");
    if !data_dir.exists() {
        return Ok(());
    }
    let mut paths = Vec::new();
    for entry in std::fs::read_dir(data_dir)? {
        let path = entry?.path();
        if path.extension().and_then(|value| value.to_str()) == Some("json")
            && path
                .file_name()
                .and_then(|value| value.to_str())
                .map(|name| name == "jobs.json" || name.starts_with("jobs-"))
                .unwrap_or(false)
        {
            paths.push(path);
        }
    }
    for path in paths {
        let text = std::fs::read_to_string(&path)?;
        let jobs: Vec<Job> = serde_json::from_str(&text)?;
        upsert_jobs(pool, &jobs).await?;
    }
    Ok(())
}

async fn health(State(state): State<AppState>) -> Response {
    match sqlx::query("SELECT 1").execute(&state.pool).await {
        Ok(_) => "ok".into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn jobs_json(State(state): State<AppState>) -> Response {
    match sqlx::query_as::<_, Job>(
        "SELECT job_id, title, job_description, job_url, posted_at, company_name, location, reposted FROM jobs ORDER BY posted_at DESC",
    )
    .fetch_all(&state.pool)
    .await
    {
        Ok(jobs) => Json(jobs).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn list_jobs(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Response {
    let hours = params
        .get("hours")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(12);
    let cutoff = Utc::now() - chrono::Duration::hours(hours);
    match sqlx::query_as::<_, Job>(
        "SELECT job_id, title, job_description, job_url, posted_at, company_name, location, reposted FROM jobs WHERE posted_at >= ? ORDER BY posted_at DESC",
    )
    .bind(cutoff)
    .fetch_all(&state.pool)
    .await
    {
        Ok(jobs) => Json(jobs).into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn collect(State(state): State<AppState>, Query(params): Query<CollectQuery>) -> Response {
    let hours = params.hours.unwrap_or(12);
    let keywords = params.keywords.unwrap_or_default();
    let location = params.location.unwrap_or_default();
    let pages = params.pages.unwrap_or(3).clamp(1, 20);
    let limit = pages * 25;
    let root = project_root();
    log_event(
        &state,
        "info",
        "collection",
        "Fresh collection started",
        serde_json::json!({"keywords": keywords, "location": location, "hours": hours, "pages": pages, "limit": limit}),
    );

    let output = tokio::process::Command::new("node")
        .arg(root.join("browser").join("collector.js"))
        .arg("--hours")
        .arg(hours.to_string())
        .arg("--keywords")
        .arg(keywords)
        .arg("--location")
        .arg(location)
        .arg("--pages")
        .arg(pages.to_string())
        .arg("--limit")
        .arg(limit.to_string())
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await;

    match output {
        Ok(output) if output.status.success() => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            if !stderr.is_empty() {
                log_process_output(&state, "collector", &stderr);
            }
            let jobs: Vec<Job> = match serde_json::from_slice(&output.stdout) {
                Ok(jobs) => jobs,
                Err(error) => {
                    log_event(&state, "error", "collection", "Collector returned invalid JSON", serde_json::json!({"error": error.to_string()}));
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(ErrorBody {
                            error: format!("Collector returned invalid JSON: {error}"),
                        }),
                    )
                        .into_response();
                }


            };
            log_event(&state, "info", "collection", "Collector finished", serde_json::json!({"job_count": jobs.len()}));
            log_event(&state, "info", "database", "Job database commit started", serde_json::json!({"job_count": jobs.len()}));
            if let Err(error) = upsert_jobs(&state.pool, &jobs).await {
                log_event(&state, "error", "database", "Job database commit failed", serde_json::json!({"error": error.to_string()}));
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ErrorBody {
                        error: format!("Database upsert failed: {error}"),
                    }),
                )
                    .into_response();
            }
            log_event(&state, "info", "database", "Job database commit completed", serde_json::json!({"job_count": jobs.len()}));
            let fresh_ids = jobs
                .iter()
                .map(|job| job.job_id.clone())
                .collect::<HashSet<_>>();
            *state
                .fresh_job_ids
                .lock()
                .expect("latest collection job ID lock poisoned") = fresh_ids;
            (StatusCode::OK, Json(jobs)).into_response()
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            log_event(&state, "error", "collection", "Collector process failed", serde_json::json!({"status": output.status.code(), "stderr": stderr}));
            (
                StatusCode::BAD_GATEWAY,
                Json(ErrorBody {
                    error: stderr,
                }),
            )
                .into_response()
        }
        Err(error) => {
            log_event(&state, "error", "collection", "Collector process could not start", serde_json::json!({"error": error.to_string()}));
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: error.to_string(),
                }),
            )
                .into_response()
        }
    }
}


async fn analyze_resume(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    log_event(&state, "info", "resume", "Resume upload received", serde_json::json!({"filename": headers.get("x-filename").and_then(|value| value.to_str().ok()).unwrap_or("resume.pdf"), "bytes": body.len()}));
    let configured_provider = std::env::var("ATS_PROVIDER").unwrap_or_else(|_| "ollama".to_string());
    let ai_threshold = std::env::var("ATS_AI_THRESHOLD")
        .ok()
        .and_then(|value| value.parse::<u8>().ok())
        .unwrap_or(85)
        .clamp(0, 100);
    let provider = params
        .get("provider")
        .map(String::as_str)
        .unwrap_or(configured_provider.as_str());
    if provider != "ollama" && provider != "external" {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "provider must be 'ollama' or 'external'".to_string(),
            }),
        )
            .into_response();
    }
    if body.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "Resume file body is empty".to_string(),
            }),
        )
            .into_response();
    }
    let job_ids = match headers
        .get("x-job-ids")
        .and_then(|value| value.to_str().ok())
        .map(serde_json::from_str::<Vec<String>>)
    {
        Some(Ok(ids)) => ids,
        Some(Err(error)) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorBody {
                    error: format!("X-Job-Ids must be a JSON array: {error}"),
                }),
            )
                .into_response();
        }
        None => {
            return (
                StatusCode::BAD_REQUEST,
                Json(ErrorBody {
                    error: "X-Job-Ids header is required and must contain fresh collection job IDs"
                        .to_string(),
                }),
            )
                .into_response();
        }
    };
    let job_ids = job_ids
        .into_iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())
        .collect::<Vec<_>>();
    if job_ids.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "X-Job-Ids must contain at least one fresh job ID".to_string(),
            }),
        )
            .into_response();
    }
    log_event(&state, "info", "fresh_jobs", "Fresh collection IDs validated", serde_json::json!({"job_count": job_ids.len()}));
    if job_ids.len() > 500 {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "X-Job-Ids cannot contain more than 500 job IDs".to_string(),
            }),
        )
            .into_response();
    }
    let all_ids_are_fresh = {
        let latest_fresh_ids = state
            .fresh_job_ids
            .lock()
            .expect("latest collection job ID lock poisoned");
        job_ids
            .iter()
            .all(|job_id| latest_fresh_ids.contains(job_id))
    };
    if !all_ids_are_fresh {
        return (
            StatusCode::BAD_REQUEST,
            Json(ErrorBody {
                error: "X-Job-Ids contains a job that is not from the latest successful collection"
                    .to_string(),
            }),
        )
            .into_response();
    }
    let filename = headers
        .get("x-filename")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("resume.pdf");
    let safe_filename = filename
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    let temp_dir = std::env::temp_dir().join(format!(
        "catch-a-job-ats-{}",
        Utc::now().timestamp_millis()
    ));
    if let Err(error) = std::fs::create_dir_all(&temp_dir) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: format!("Create ATS temp directory failed: {error}"),
            }),
        )
            .into_response();
    }
    let resume_path = temp_dir.join(safe_filename);
    if let Err(error) = std::fs::write(&resume_path, &body) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: format!("Write resume temp file failed: {error}"),
            }),
        )
            .into_response();
    }
    let mut builder = QueryBuilder::<MySql>::new(
        "SELECT job_id, title, job_description, job_url, posted_at, company_name, location, reposted FROM jobs WHERE job_id IN (",
    );
    {
        let mut separated = builder.separated(", ");
        for job_id in &job_ids {
            separated.push_bind(job_id);
        }
    }
    builder.push(") ORDER BY posted_at DESC");
    let jobs = match builder.build_query_as::<Job>().fetch_all(&state.pool).await {
        Ok(jobs) => jobs,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: format!("Load jobs failed: {error}"),
                }),
            )
                .into_response();
        }
    };
    let ats_jobs = jobs
        .into_iter()
        .map(|job| AtsJob {
            job_id: job.job_id,
            title: job.title,
            job_description: job.job_description,
            job_url: job.job_url,
            posted_at: job.posted_at,
            company_name: job.company_name,
            location: job.location,
        })
        .collect::<Vec<_>>();
    let jobs_path = temp_dir.join("jobs.json");
    let jobs_json = match serde_json::to_vec(&ats_jobs) {
        Ok(value) => value,
        Err(error) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: format!("Serialize jobs failed: {error}"),
                }),
            )
                .into_response();
        }
    };
    if let Err(error) = std::fs::write(&jobs_path, jobs_json) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: format!("Write jobs temp file failed: {error}"),
            }),
        )
            .into_response();
    }
    let root = project_root();
    log_event(&state, "info", "ats", "ATS analysis started", serde_json::json!({"provider": provider, "job_count": job_ids.len(), "ai_threshold": ai_threshold}));
    let output = tokio::process::Command::new("node")
        .arg(root.join("ats").join("ats.js"))
        .arg("analyze")
        .arg("--file")
        .arg(&resume_path)
        .arg("--jobs")
        .arg(&jobs_path)
        .arg("--provider")
        .arg(provider)
        .arg("--threshold")
        .arg(ai_threshold.to_string())
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await;
    let _ = std::fs::remove_dir_all(&temp_dir);
    match output {
        Ok(output) if output.status.success() => match serde_json::from_slice::<serde_json::Value>(&output.stdout) {
            Ok(analysis) => {
                let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
                if !stderr.is_empty() {
                    log_process_output(&state, "ats", &stderr);
                }
                log_event(&state, "info", "ats", "ATS analysis completed", serde_json::json!({"job_count": analysis.get("jobs").and_then(|value| value.as_array()).map_or(0, |jobs| jobs.len()), "ai_eligible_count": analysis.get("ai_eligible_job_ids").and_then(|value| value.as_array()).map_or(0, |ids| ids.len()), "ai_threshold": ai_threshold}));
                let resume_fingerprint = analysis
                    .get("resume")
                    .and_then(|value| value.get("fingerprint"))
                    .and_then(|value| value.as_str())
                    .unwrap_or("");
                let provider_name = analysis
                    .get("provider")
                    .and_then(|value| value.as_str())
                    .unwrap_or(provider);
                let jobs = analysis.get("jobs").and_then(|value| value.as_array());
                if resume_fingerprint.is_empty() || jobs.is_none() {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(ErrorBody {
                            error: "ATS analyzer response was missing fingerprint or jobs".to_string(),
                        }),
                    )
                        .into_response();
                }
                for job in jobs.map_or(&[][..], |value| value.as_slice()) {
                    let job_id = job.get("job_id").and_then(|value| value.as_str()).unwrap_or("");
                    let json_string = |key: &str| {
                        job.get(key)
                            .and_then(|value| serde_json::to_string(value).ok())
                            .unwrap_or_else(|| "[]".to_string())
                    };
                    let number = |key: &str| {
                        job.get(key).and_then(|value| value.as_i64()).unwrap_or(0) as i32
                    };
                    let ai_score = job.get("ai_score").and_then(|value| value.as_i64()).map(|value| value as i32);
                    let ai_summary = job.get("ai_summary").and_then(|value| value.as_str()).unwrap_or("");
                    let ai_reviewed = job.get("ai_reviewed").and_then(|value| value.as_bool()).unwrap_or(false);
                    if job_id.is_empty() {
                        continue;
                    }
                    if let Err(error) = sqlx::query(
                        r#"INSERT INTO ats_scores
                        (job_id, resume_fingerprint, overall_score, exact_keyword_score, skills_score, title_score, semantic_score, experience_score, ats_compatibility_score, ai_score, ai_summary, ai_suggestions, matched_skills, missing_skills, matched_keywords, ai_reviewed, provider)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS JSON), CAST(? AS JSON), CAST(? AS JSON), CAST(? AS JSON), ?, ?)
                        ON DUPLICATE KEY UPDATE
                        overall_score=VALUES(overall_score), exact_keyword_score=VALUES(exact_keyword_score), skills_score=VALUES(skills_score), title_score=VALUES(title_score), semantic_score=VALUES(semantic_score), experience_score=VALUES(experience_score), ats_compatibility_score=VALUES(ats_compatibility_score), ai_score=VALUES(ai_score), ai_summary=VALUES(ai_summary), ai_suggestions=VALUES(ai_suggestions), matched_skills=VALUES(matched_skills), missing_skills=VALUES(missing_skills), matched_keywords=VALUES(matched_keywords), ai_reviewed=VALUES(ai_reviewed), provider=VALUES(provider)"#,
                    )
                    .bind(job_id)
                    .bind(resume_fingerprint)
                    .bind(number("overall_score"))
                    .bind(number("exact_keyword_score"))
                    .bind(number("skills_score"))
                    .bind(number("title_score"))
                    .bind(number("semantic_score"))
                    .bind(number("experience_score"))
                    .bind(number("ats_compatibility_score"))
                    .bind(ai_score)
                    .bind(ai_summary)
                    .bind(json_string("ai_suggestions"))
                    .bind(json_string("matched_skills"))
                    .bind(json_string("missing_skills"))
                    .bind(json_string("matched_keywords"))
                    .bind(ai_reviewed)
                    .bind(provider_name)
                    .execute(&state.pool)
                    .await
                    {
                        log_event(&state, "error", "database", "ATS score save failed", serde_json::json!({"job_id": job_id, "error": error.to_string()}));
                        return (
                            StatusCode::INTERNAL_SERVER_ERROR,
                            Json(ErrorBody {
                                error: format!("Save ATS score failed: {error}"),
                            }),
                        )
                            .into_response();
                    }
                }
                log_event(&state, "info", "database", "ATS scores saved", serde_json::json!({"job_count": jobs.map_or(0, |items| items.len()), "resume_fingerprint": resume_fingerprint}));
                (StatusCode::OK, Json(analysis)).into_response()
            },
            Err(error) => (
                StatusCode::BAD_GATEWAY,
                Json(ErrorBody {
                    error: format!("ATS analyzer returned invalid JSON: {error}"),
                }),
            )
                .into_response(),
        },
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            log_event(&state, "error", "ats", "ATS process failed", serde_json::json!({"status": output.status.code(), "stderr": stderr}));
            (
                StatusCode::BAD_GATEWAY,
                Json(ErrorBody {
                    error: stderr,
                }),
            )
                .into_response()
        }
        Err(error) => {
            log_event(&state, "error", "ats", "ATS process could not start", serde_json::json!({"error": error.to_string()}));
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: format!("Run ATS analyzer failed: {error}"),
                }),
            )
                .into_response()
        }
    }
}

#[tokio::main]
async fn main() {
    match dotenvy::dotenv() {
        Ok(_) => {}
        Err(error) if error.not_found() => {}
        Err(error) => panic!("failed to load .env: {error}"),
    }
    let database_url = std::env::var("MYSQL_URL")
        .unwrap_or_else(|_| "mysql://root:@127.0.0.1:3306/catch_a_job".to_string());
    let pool = MySqlPoolOptions::new()
        .max_connections(10)
        .connect(&database_url)
        .await
        .expect("connect to MySQL; set MYSQL_URL and create the catch_a_job database");
    initialize_database(&pool)
        .await
        .expect("initialize MySQL schema");
    migrate_json_files(&pool)
        .await
        .expect("migrate existing JSON job archives");

    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);
    let state = AppState {
        pool,
        fresh_job_ids: Arc::new(Mutex::new(HashSet::new())),
        logs: Arc::new(Mutex::new(Vec::new())),
    };
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/jobs", get(list_jobs))
        .route("/api/jobs.json", get(jobs_json))
        .route("/api/jobs/collect", post(collect))
        .route("/api/resume/analyze", post(analyze_resume))
        .route("/api/logs", get(logs))
        .with_state(state)
        .layer(cors);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:8080")
        .await
        .expect("bind backend");
    println!("Catch-A-Job API listening on http://127.0.0.1:8080");
    axum::serve(listener, app).await.expect("serve");
}
