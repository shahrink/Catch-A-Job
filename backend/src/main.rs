use axum::{
    extract::Query,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf, process::Stdio};
use tower_http::cors::{Any, CorsLayer};

#[derive(Clone, Debug, Deserialize, Serialize)]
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
}

#[derive(Default, Deserialize)]
struct CollectQuery {
    hours: Option<u32>,
    keywords: Option<String>,
    location: Option<String>,
}

#[derive(Serialize)]
struct ErrorBody {
    error: String,
}

fn project_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("backend parent")
        .to_path_buf()
}

fn jobs_path() -> PathBuf {
    project_root().join("data").join("jobs.json")
}

fn read_jobs() -> Result<Vec<Job>, std::io::Error> {
    let path = jobs_path();
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(path)?;
    serde_json::from_str(&text)
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidData, error))
}

async fn health() -> &'static str {
    "ok"
}

async fn jobs_json() -> Response {
    match std::fs::read_to_string(jobs_path()) {
        Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(jobs) => Json(jobs).into_response(),
            Err(error) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(ErrorBody {
                    error: error.to_string(),
                }),
            )
                .into_response(),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            Json(serde_json::json!([])).into_response()
        }
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn list_jobs(Query(params): Query<HashMap<String, String>>) -> Response {
    let hours = params
        .get("hours")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(12);
    let cutoff = Utc::now() - chrono::Duration::hours(hours);
    match read_jobs() {
        Ok(jobs) => Json(
            jobs.into_iter()
                .filter(|job| {
                    job.posted_at
                        .as_ref()
                        .map(|time| time.timestamp() >= cutoff.timestamp())
                        .unwrap_or(false)
                })
                .collect::<Vec<_>>(),
        )
        .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn collect(Query(params): Query<CollectQuery>) -> Response {
    let hours = params.hours.unwrap_or(12);
    let keywords = params.keywords.unwrap_or_default();
    let location = params.location.unwrap_or_default();
    let root = project_root();

    let output = tokio::process::Command::new("node")
        .arg(root.join("browser").join("collector.js"))
        .arg("--hours")
        .arg(hours.to_string())
        .arg("--keywords")
        .arg(keywords)
        .arg("--location")
        .arg(location)
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await;

    match output {
        Ok(output) if output.status.success() => {
            let jobs: Vec<Job> = match serde_json::from_slice(&output.stdout) {
                Ok(jobs) => jobs,
                Err(error) => {
                    return (
                        StatusCode::BAD_GATEWAY,
                        Json(ErrorBody {
                            error: format!("Collector returned invalid JSON: {error}"),
                        }),
                    )
                        .into_response();
                }
            };
            if let Err(error) = std::fs::create_dir_all(root.join("data")) {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ErrorBody {
                        error: error.to_string(),
                    }),
                )
                    .into_response();
            }
            if let Err(error) =
                std::fs::write(jobs_path(), serde_json::to_vec_pretty(&jobs).unwrap())
            {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(ErrorBody {
                        error: error.to_string(),
                    }),
                )
                    .into_response();
            }
            (StatusCode::OK, Json(jobs)).into_response()
        }
        Ok(output) => (
            StatusCode::BAD_GATEWAY,
            Json(ErrorBody {
                error: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            }),
        )
            .into_response(),
        Err(error) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ErrorBody {
                error: error.to_string(),
            }),
        )
            .into_response(),
    }
}

#[tokio::main]
async fn main() {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);
    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/jobs", get(list_jobs))
        .route("/api/jobs.json", get(jobs_json))
        .route("/api/jobs/collect", post(collect))
        .layer(cors);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:8080")
        .await
        .expect("bind backend");
    println!("Catch-A-Job API listening on http://127.0.0.1:8080");
    axum::serve(listener, app).await.expect("serve");
}
