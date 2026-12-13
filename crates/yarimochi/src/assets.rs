//! Front-end files, embedded in the binary so that the release is one file.

use axum::http::header;
use axum::response::IntoResponse;

const INDEX_HTML: &str = include_str!("../static/index.html");
const APP_JS: &str = include_str!("../static/app.js");
const IXFIG_JS: &str = include_str!("../static/ixfig.js");
const APP_CSS: &str = include_str!("../static/app.css");
// The same mark as the README logo, so the tab and the repository match.
const FAVICON_SVG: &str = include_str!("../../../assets/logo/icon.svg");

// The page, script and style change with every build of the binary. `no-cache`
// makes the browser ask again each time, so a restarted server is never shown
// through an old script kept from the last one.
fn fresh(content_type: &'static str, body: &'static str) -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        body,
    )
}

pub async fn index() -> impl IntoResponse {
    fresh("text/html; charset=utf-8", INDEX_HTML)
}

pub async fn app_js() -> impl IntoResponse {
    fresh("text/javascript; charset=utf-8", APP_JS)
}

pub async fn ixfig_js() -> impl IntoResponse {
    fresh("text/javascript; charset=utf-8", IXFIG_JS)
}

pub async fn app_css() -> impl IntoResponse {
    fresh("text/css; charset=utf-8", APP_CSS)
}

pub async fn favicon() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "image/svg+xml")], FAVICON_SVG)
}
