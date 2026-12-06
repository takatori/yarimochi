//! Phase-0 probe for the Query view: can we record every read (path, byte range,
//! order) that lance makes while running a query? Wraps the object store with
//! lance-io's IOTracker (request records need its `test-util` feature).
//!
//! cargo run -p yarimochi-core --example probe_io -- sample_db/demo.lance
use std::sync::Arc;

use futures::TryStreamExt;
use lance::dataset::builder::DatasetBuilder;
use lance::dataset::ReadParams;
use lance_io::object_store::ObjectStoreParams;
use lance_io::utils::tracking_store::IOTracker;

#[tokio::main]
async fn main() {
    let path = std::env::args().nth(1).expect("dataset path");
    for (label, filter) in [("id = 60000", "id = 60000"), ("price > 99", "price > 99")] {
        let tracker = Arc::new(IOTracker::default());
        let params = ReadParams {
            store_options: Some(ObjectStoreParams {
                object_store_wrapper: Some(tracker.clone()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let ds = DatasetBuilder::from_uri(&path)
            .with_read_params(params)
            .load()
            .await
            .unwrap();
        let opened = tracker.incremental_stats();
        let mut scan = ds.scan();
        scan.filter(filter).unwrap();
        println!("== {label}\n{}", scan.explain_plan(false).await.unwrap());
        let batches: Vec<_> = scan
            .try_into_stream()
            .await
            .unwrap()
            .try_collect()
            .await
            .unwrap();
        let rows: usize = batches.iter().map(|b| b.num_rows()).sum();
        let q = tracker.incremental_stats();
        println!(
            "open: {} reads, {} B; query: {rows} rows, {} reads, {} B",
            opened.read_iops, opened.read_bytes, q.read_iops, q.read_bytes
        );
        for (i, r) in opened.requests.iter().chain(q.requests.iter()).enumerate() {
            let range = r.range.as_ref().map_or("-".into(), |x| {
                format!("{}..{} ({} B)", x.start, x.end, x.end - x.start)
            });
            println!("{i:>3} {:<10} {:<70} {range}", r.method, r.path.to_string());
        }
    }
}
