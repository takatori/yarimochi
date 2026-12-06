//! Phase 0 probe for views 5 and 6: read one data file's metadata with
//! lance-file and print its layout and page encodings.
//!
//!     cargo run -p yarimochi-core --example probe_file -- ./sample_db/demo.lance [fragment] [file]

use lance::dataset::Dataset;
use lance_file::reader::{describe_encoding, FileReader};
use lance_io::scheduler::{ScanScheduler, SchedulerConfig};
use lance_io::utils::CachedFileSize;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let uri = args
        .next()
        .expect("usage: probe_file <dataset.lance> [fragment] [file]");
    let frag_no: usize = args.next().map_or(0, |s| s.parse().unwrap());
    let file_no: usize = args.next().map_or(0, |s| s.parse().unwrap());

    let ds = Dataset::open(&uri).await?;
    let frag = &ds.manifest().fragments[frag_no];
    let file = &frag.files[file_no];
    let path = ds.data_dir().join(file.path.as_str());
    println!("## file {path}");

    let store = ds.object_store(None).await?;
    let scheduler = ScanScheduler::new(store, SchedulerConfig::default_for_testing());
    let fs = scheduler
        .open_file(&path, &CachedFileSize::unknown())
        .await?;
    let m = FileReader::read_all_metadata(&fs).await?;

    println!(
        "version={}.{} rows={} size={} data={} colmeta={} global={} footer_tables={}",
        m.major_version,
        m.minor_version,
        m.num_rows,
        m.file_size_bytes,
        m.num_data_bytes,
        m.num_column_metadata_bytes,
        m.num_global_buffer_bytes,
        m.num_footer_bytes
    );
    println!("global buffers: {:?}", m.file_buffers);
    println!(
        "schema fields: {:?}",
        m.file_schema
            .fields
            .iter()
            .map(|f| &f.name)
            .collect::<Vec<_>>()
    );
    println!(
        "column_metadatas={} column_infos={}",
        m.column_metadatas.len(),
        m.column_infos.len()
    );
    for (i, info) in m.column_infos.iter().enumerate() {
        println!(
            "  info[{i}] {}",
            format!("{info:?}").chars().take(300).collect::<String>()
        );
    }

    for (i, col) in m.column_metadatas.iter().enumerate() {
        println!(
            "\n### column {i}: pages={} col_buffers={:?}/{:?}",
            col.pages.len(),
            col.buffer_offsets,
            col.buffer_sizes
        );
        for (j, page) in col.pages.iter().enumerate().take(2) {
            let enc = describe_encoding(page);
            println!(
                "  page {j}: length={} priority={} offsets={:?} sizes={:?}",
                page.length, page.priority, page.buffer_offsets, page.buffer_sizes
            );
            let compact: String = enc.split_whitespace().collect::<Vec<_>>().join(" ");
            println!(
                "    encoding: {}",
                compact.chars().take(900).collect::<String>()
            );
        }
    }
    Ok(())
}
