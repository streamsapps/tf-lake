mod bench;
mod compiler;
mod db;
mod engine;
mod server;
mod template;

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{fs, io, path::Path};

fn input(file: &str) -> Result<Value> {
    if file == "-" {
        Ok(serde_json::from_reader(io::stdin().lock())?)
    } else {
        Ok(serde_json::from_reader(fs::File::open(file)?)?)
    }
}

fn main() -> Result<()> {
    let mut args: Vec<_> = std::env::args().skip(1).collect();
    // Non-commercial corpora (CC BY-NC) are served only when explicitly requested.
    let noncommercial = args.iter().any(|a| a == "--noncommercial");
    args.retain(|a| a != "--noncommercial");
    let contract = engine::Contract::load()?;
    if let [flag, dir] = args.as_slice()
        && flag == "--bench"
    {
        let result = bench::run(&contract, Path::new(dir), input("-")?)?;
        println!("{result}");
        return Ok(());
    }
    let root = std::env::var_os("NUBEREA_SEARCH_DATA_DIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| Path::new(env!("CARGO_MANIFEST_DIR")).join("../data"));
    let app = server::App::new(db::Lake::open(&root, noncommercial)?, contract);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    if args == ["--stdio"] {
        return rt.block_on(server::serve(app));
    }
    let describe = args.first().is_some_and(|s| s == "--describe");
    let files = &args[usize::from(describe)..];
    ensure!(
        files.len() == 1 || (describe && files.is_empty()),
        "Usage: tf-lake [--noncommercial] --stdio | [--describe] <request.json | ->"
    );
    let request = match files.first() {
        Some(file) => input(file)?,
        None => json!({}),
    };
    let data = rt.block_on(app.execute(describe, request))?;
    println!("{}", serde_json::to_string_pretty(&data)?);
    Ok(())
}
