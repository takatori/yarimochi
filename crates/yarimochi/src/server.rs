//! HTTP API and static files for the browser viewer. Read-only: no endpoint
//! writes to a dataset (docs/design.md, "初版の範囲").

use std::collections::BTreeMap;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use yarimochi_core::dataset::{self, LANCE_VERSION};
use yarimochi_core::{columns, files, indexes, map, query, storage, Error};

use crate::assets;

/// Datasets served, by name (the directory name, e.g. `demo.lance`).
struct AppState {
    datasets: BTreeMap<String, PathBuf>,
}

type Shared = Arc<AppState>;

pub async fn serve(root: &Path, addr: SocketAddr) -> Result<(), Box<dyn std::error::Error>> {
    let found = storage::find_datasets(root)?;
    if found.is_empty() {
        return Err(format!(
            "no Lance dataset found at {} (expected a directory containing _versions/)",
            root.display()
        )
        .into());
    }
    let datasets: BTreeMap<String, PathBuf> = found
        .into_iter()
        .map(|p| {
            let name = p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| p.display().to_string());
            (name, p)
        })
        .collect();
    for name in datasets.keys() {
        eprintln!("  dataset: {name}");
    }

    let app = Router::new()
        .route("/", get(assets::index))
        .route("/app.js", get(assets::app_js))
        .route("/ixfig.js", get(assets::ixfig_js))
        .route("/app.css", get(assets::app_css))
        .route("/favicon.svg", get(assets::favicon))
        .route("/healthz", get(healthz))
        .route("/api/datasets", get(list_datasets))
        .route("/api/datasets/{ds}", get(overview))
        .route("/api/datasets/{ds}/storage", get(storage_map))
        .route("/api/datasets/{ds}/versions", get(versions))
        .route("/api/datasets/{ds}/versions/{v}/diff", get(diff))
        .route("/api/datasets/{ds}/fragments", get(fragments))
        .route("/api/datasets/{ds}/map", get(table_map))
        .route("/api/datasets/{ds}/columns", get(dataset_columns))
        .route("/api/datasets/{ds}/columns/{name}", get(column_detail))
        .route("/api/datasets/{ds}/files/layout", get(file_layout))
        .route("/api/datasets/{ds}/indices/{name}", get(index_detail))
        .route("/api/datasets/{ds}/query", get(run_query))
        .route("/api/datasets/{ds}/files/columns", get(file_columns))
        .with_state(Arc::new(AppState { datasets }));

    let listener = tokio::net::TcpListener::bind(addr).await?;
    eprintln!("yarimochi: serving on http://{}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}

// ------------------------------------------------------------------ errors

struct ApiError(Error);

impl From<Error> for ApiError {
    fn from(e: Error) -> Self {
        ApiError(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0 {
            Error::NotFound(_) => StatusCode::NOT_FOUND,
            Error::BadRequest(_) => StatusCode::BAD_REQUEST,
            Error::Io(_) | Error::Lance(_) => StatusCode::INTERNAL_SERVER_ERROR,
        };
        let body = Json(serde_json::json!({ "error": self.0.to_string() }));
        (status, [(header::CACHE_CONTROL, "no-store")], body).into_response()
    }
}

type ApiResult<T> = Result<Json<T>, ApiError>;

fn dataset_path(state: &AppState, name: &str) -> Result<PathBuf, ApiError> {
    state
        .datasets
        .get(name)
        .cloned()
        .ok_or_else(|| Error::NotFound(format!("dataset {name}")).into())
}

// ------------------------------------------------------------------ handlers

#[derive(Serialize)]
struct Health {
    status: &'static str,
    lance_version: &'static str,
    write_enabled: bool,
}

async fn healthz() -> Json<Health> {
    Json(Health {
        status: "ok",
        lance_version: LANCE_VERSION,
        write_enabled: false,
    })
}

#[derive(Serialize)]
struct DatasetEntry {
    name: String,
}

async fn list_datasets(State(state): State<Shared>) -> Json<Vec<DatasetEntry>> {
    Json(
        state
            .datasets
            .keys()
            .map(|name| DatasetEntry { name: name.clone() })
            .collect(),
    )
}

#[derive(Deserialize)]
struct VersionQuery {
    version: Option<u64>,
}

async fn overview(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<VersionQuery>,
) -> ApiResult<dataset::Overview> {
    let path = dataset_path(&state, &ds)?;
    Ok(Json(dataset::overview(&path, q.version).await?))
}

async fn storage_map(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
) -> ApiResult<dataset::StorageMap> {
    let path = dataset_path(&state, &ds)?;
    Ok(Json(dataset::storage_map(&path).await?))
}

async fn versions(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
) -> ApiResult<dataset::VersionList> {
    let path = dataset_path(&state, &ds)?;
    Ok(Json(dataset::versions(&path).await?))
}

#[derive(Deserialize)]
struct DiffQuery {
    base: u64,
}

async fn diff(
    State(state): State<Shared>,
    UrlPath((ds, v)): UrlPath<(String, u64)>,
    Query(q): Query<DiffQuery>,
) -> ApiResult<dataset::VersionDiff> {
    let path = dataset_path(&state, &ds)?;
    Ok(Json(dataset::diff(&path, v, q.base).await?))
}

async fn fragments(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<VersionQuery>,
) -> ApiResult<dataset::FragmentList> {
    let path = dataset_path(&state, &ds)?;
    Ok(Json(dataset::fragments(&path, q.version).await?))
}

#[derive(Deserialize)]
struct FileQuery {
    /// Data file path relative to the dataset root, e.g. `data/xxx.lance`.
    path: String,
    version: Option<u64>,
}

#[derive(Deserialize)]
struct RunQuery {
    q: String,
    version: Option<u64>,
}

/// Runs a query (read-only: a filter, a full-text search or a nearest search).
async fn run_query(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<RunQuery>,
) -> ApiResult<query::QueryRun> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(query::run(&root, q.version, &q.q).await?))
}

async fn index_detail(
    State(state): State<Shared>,
    UrlPath((ds, name)): UrlPath<(String, String)>,
    Query(q): Query<VersionQuery>,
) -> ApiResult<indexes::IndexDetail> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(indexes::index_detail(&root, q.version, &name).await?))
}

async fn file_layout(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<FileQuery>,
) -> ApiResult<files::FileLayout> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(files::file_layout(&root, q.version, &q.path).await?))
}

async fn file_columns(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<FileQuery>,
) -> ApiResult<files::ColumnSizes> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(files::column_sizes(&root, q.version, &q.path).await?))
}

async fn table_map(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<VersionQuery>,
) -> ApiResult<map::TableMap> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(map::table_map(&root, q.version).await?))
}

async fn dataset_columns(
    State(state): State<Shared>,
    UrlPath(ds): UrlPath<String>,
    Query(q): Query<VersionQuery>,
) -> ApiResult<columns::DatasetColumns> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(columns::dataset_columns(&root, q.version).await?))
}

async fn column_detail(
    State(state): State<Shared>,
    UrlPath((ds, name)): UrlPath<(String, String)>,
    Query(q): Query<VersionQuery>,
) -> ApiResult<columns::ColumnDetail> {
    let root = dataset_path(&state, &ds)?;
    Ok(Json(columns::column_detail(&root, q.version, &name).await?))
}
