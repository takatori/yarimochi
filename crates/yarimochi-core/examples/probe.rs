//! Phase 0 probe: call the lance APIs the viewer needs and print what comes
//! back. The output is pasted into docs/api-notes.md.
//!
//!     cargo run -p yarimochi-core --example probe -- ./sample_db/demo.lance

use lance::dataset::Dataset;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let uri = std::env::args()
        .nth(1)
        .expect("usage: probe <dataset.lance>");
    let ds = Dataset::open(&uri).await?;

    let version = ds.version();
    println!("## version()\n{version:#?}\n");

    let versions = ds.versions().await?;
    println!("## versions(): {} entries", versions.len());
    for v in &versions {
        println!("v{} {} {:?}", v.version, v.timestamp, v.metadata);
    }
    println!();

    println!("## count_rows(None) = {}", ds.count_rows(None).await?);
    println!(
        "## count_deleted_rows() = {}\n",
        ds.count_deleted_rows().await?
    );

    let m = ds.manifest();
    println!("## manifest");
    println!("version={} writer={:?}", m.version, m.writer_version);
    println!("data_storage_format={:?}", m.data_storage_format);
    println!(
        "max_fragment_id={:?} next_row_id={}",
        m.max_fragment_id, m.next_row_id
    );
    println!("transaction_file={:?}", m.transaction_file);
    println!("fields:");
    for f in m.schema.fields_pre_order() {
        println!("  id={} name={} type={:?}", f.id, f.name, f.data_type());
    }
    println!();

    println!("## fragments: {}", m.fragments.len());
    for frag in m.fragments.iter() {
        println!(
            "fragment id={} physical_rows={:?} deletion={:?}",
            frag.id, frag.physical_rows, frag.deletion_file
        );
        for f in &frag.files {
            println!(
                "  file {} fields={:?} cols={:?} v{}.{} size={:?}",
                f.path,
                f.fields,
                f.column_indices,
                f.file_major_version,
                f.file_minor_version,
                f.file_size_bytes
            );
        }
    }
    println!();

    println!("## tags");
    for (name, tag) in ds.tags().list().await? {
        println!("{name}: {tag:?}");
    }
    println!();

    println!("## transactions");
    for v in &versions {
        let txn = ds.read_transaction_by_version(v.version).await?;
        match txn {
            Some(t) => println!(
                "v{}: {} props={:?}",
                v.version,
                t.operation.name(),
                t.transaction_properties
            ),
            None => println!("v{}: none", v.version),
        }
    }
    Ok(())
}
