//! yarimochi command line: `storage` prints the size breakdown, `serve` starts
//! the read-only browser viewer.

mod assets;
mod server;

use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use clap::{Parser, Subcommand};
use yarimochi_core::storage::{self, StorageReport};

#[derive(Parser)]
#[command(name = "yarimochi", version, about = "See inside Lance tables")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Print how much space each kind of file takes.
    Storage {
        /// A .lance dataset directory, or a LanceDB directory that contains them.
        path: PathBuf,
        /// Print machine-readable JSON instead of a table.
        #[arg(long)]
        json: bool,
    },
    /// Start the read-only browser viewer.
    Serve {
        /// A .lance dataset directory, or a LanceDB directory that contains them.
        #[arg(env = "DATA_PATH", default_value = "/data")]
        path: PathBuf,
        #[arg(long, env = "PORT", default_value_t = 8080)]
        port: u16,
        /// Address to listen on. There is no authentication: keep it on loopback.
        #[arg(long, env = "HOST", default_value = "127.0.0.1")]
        host: IpAddr,
    },
}

fn main() -> ExitCode {
    match Cli::parse().command {
        Command::Storage { path, json } => run_storage(&path, json),
        Command::Serve { path, port, host } => {
            let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
            match runtime.block_on(server::serve(&path, SocketAddr::new(host, port))) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("error: {e}");
                    ExitCode::FAILURE
                }
            }
        }
    }
}

fn run_storage(path: &Path, json: bool) -> ExitCode {
    let shown = path.display();
    let datasets = match storage::find_datasets(path) {
        Ok(datasets) => datasets,
        Err(e) => {
            eprintln!("error: cannot read {shown}: {e}");
            return ExitCode::FAILURE;
        }
    };
    if datasets.is_empty() {
        eprintln!(
            "error: no Lance dataset found at {shown} (expected a directory containing _versions/)"
        );
        return ExitCode::FAILURE;
    }

    let mut reports = Vec::new();
    for dataset in &datasets {
        match storage::scan(dataset) {
            Ok(report) => reports.push(report),
            Err(e) => {
                eprintln!("error: cannot scan {}: {e}", dataset.display());
                return ExitCode::FAILURE;
            }
        }
    }

    if json {
        let body: Vec<String> = reports.iter().map(StorageReport::to_json).collect();
        println!("[{}]", body.join(","));
    } else {
        for (i, report) in reports.iter().enumerate() {
            if i > 0 {
                println!();
            }
            print_table(report);
        }
    }
    ExitCode::SUCCESS
}

fn print_table(report: &StorageReport) {
    println!("{}", report.root.display());
    println!(
        "{:<12} {:>7} {:>12} {:>7}",
        "kind", "files", "size", "share"
    );
    for s in report.by_kind() {
        let share = if report.total_bytes == 0 {
            0.0
        } else {
            s.bytes as f64 * 100.0 / report.total_bytes as f64
        };
        println!(
            "{:<12} {:>7} {:>12} {:>6.1}%",
            s.kind.as_str(),
            s.files,
            human_bytes(s.bytes),
            share
        );
    }
    println!(
        "{:<12} {:>7} {:>12}",
        "total",
        report.files.len(),
        human_bytes(report.total_bytes)
    );
}

/// Formats a byte count with binary units, e.g. `426.0 MB`.
fn human_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

#[cfg(test)]
mod tests {
    use super::human_bytes;

    #[test]
    fn formats_bytes() {
        assert_eq!(human_bytes(0), "0 B");
        assert_eq!(human_bytes(1023), "1023 B");
        assert_eq!(human_bytes(1024), "1.0 KB");
        assert_eq!(human_bytes(446_693_376), "426.0 MB");
    }
}
