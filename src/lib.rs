use std::time::{Duration, Instant};

use futures::StreamExt;
use serde_json::{Value, json};
use spin_sdk::http::body::IncomingBodyExt;
use spin_sdk::http::{HeaderMap, IntoResponse, Request, Response, StatusCode};
use spin_sdk::http_service;

/// Well under the 15 s wall-time limit of the standard Akamai Functions tier.
const MAX_HOLD_MS: u64 = 8_000;

/// - `/probe?hold_ms=N` waits N ms *before touching the body*, then reads it and
///   reports what arrived. The host should only emit `100 Continue` once the body
///   is read, so a 100 seen by the client before N ms came from an intermediary.
/// - `/reject` answers 417 without ever reading the body. No 100 should be sent.
#[http_service]
async fn handle(req: Request) -> anyhow::Result<impl IntoResponse> {
    let start = Instant::now();
    let (parts, body) = req.into_parts();
    let mut report = describe(&parts.headers);
    report["method"] = json!(parts.method.as_str());

    let status = match parts.uri.path() {
        "/probe" => {
            let hold = hold_ms(parts.uri.query());
            spin_sdk::time::sleep(Duration::from_millis(hold)).await;

            let read_started = start.elapsed();
            let (mut bytes, mut error) = (0usize, None);
            let mut chunks = body.stream();
            while let Some(chunk) = chunks.next().await {
                match chunk {
                    Ok(data) => bytes += data.len(),
                    Err(e) => {
                        error = Some(format!("{e:?}"));
                        break;
                    }
                }
            }
            report["body"] = json!({
                "read": true,
                "bytes": bytes,
                "error": error,
                "hold_ms": hold,
                "read_started_ms": read_started.as_millis() as u64,
                "read_finished_ms": start.elapsed().as_millis() as u64,
            });
            StatusCode::OK
        }
        "/reject" => {
            report["body"] = json!({ "read": false });
            StatusCode::EXPECTATION_FAILED
        }
        _ => {
            report["usage"] = json!("POST /probe?hold_ms=2000 or POST /reject; see client/probe.mjs");
            StatusCode::NOT_FOUND
        }
    };

    println!("{} {} {report}", parts.method, parts.uri.path());
    Ok(Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .header("cache-control", "no-store")
        .body(format!("{report}\n"))?)
}

/// `expect` is what survived the trip; `control` is a marker the client adds whenever
/// it sends `Expect`, in a header no intermediary has a reason to touch.
fn describe(headers: &HeaderMap) -> Value {
    let get = |name: &str| -> Vec<String> {
        headers
            .get_all(name)
            .iter()
            .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned())
            .collect()
    };
    // Names only: values could include infrastructure details added in transit.
    let mut names: Vec<&str> = headers.keys().map(|k| k.as_str()).collect();
    names.sort_unstable();
    json!({
        "app": "expect-continue",
        "probe_id": get("x-probe-id").first(),
        "expect": get("expect"),
        "control": get("x-probe-expect"),
        "header_names": names,
    })
}

fn hold_ms(query: Option<&str>) -> u64 {
    query
        .unwrap_or_default()
        .split('&')
        .find_map(|pair| pair.strip_prefix("hold_ms="))
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
        .min(MAX_HOLD_MS)
}
