use crate::{
    compiler,
    db::{Lake, ids},
    engine::Contract,
};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{mem::MaybeUninit, path::Path, time::Instant};

#[derive(Deserialize)]
struct Job {
    request: Value,
    expected: usize,
    warmup: usize,
    iterations: usize,
    key: String,
}

fn usage() -> Result<libc::rusage> {
    let mut data = MaybeUninit::uninit();
    // SAFETY: getrusage writes one rusage into a valid pointer on success.
    unsafe {
        if libc::getrusage(libc::RUSAGE_SELF, data.as_mut_ptr()) != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(data.assume_init())
    }
}
fn ms(t: libc::timeval) -> f64 {
    t.tv_sec as f64 * 1000.0 + t.tv_usec as f64 / 1000.0
}
fn rss() -> Result<usize> {
    Ok(memory_stats::memory_stats()
        .context("RSS unavailable")?
        .physical_mem)
}

pub fn run(contract: &Contract, root: &Path, input: Value) -> Result<Value> {
    let job: Job = serde_json::from_value(input)?;
    ensure!(
        (1..=1000).contains(&job.iterations) && job.warmup <= 1000,
        "Invalid repetitions"
    );
    let start = Instant::now();
    // Local conformance and benchmarks read every published profile.
    let lake = Lake::open(root, true)?;
    let c = lake.db.connect()?;
    let open_ms = start.elapsed().as_secs_f64() * 1000.0;
    let open_rss = rss()?;
    ensure!(lake.key == job.key, "Catalog changed during benchmark");
    let p = lake
        .profiles
        .get(job.request["corpus"].as_str().context("Missing corpus")?)
        .context("Unknown corpus")?;
    let source = lake.source(p);
    let index = lake.slots(p);
    let mut samples = Vec::new();
    let mut digest = None;
    for iteration in 0..=job.iterations + job.warmup {
        let before = usage()?;
        let timer = Instant::now();
        let req = contract.parse(&job.request, &lake)?;
        let plan = compiler::compile(&req, p, &source, &index, false)?;
        let sql = format!("SELECT * EXCLUDE (start_slot) FROM ({})", plan.sql);
        let mut rows = ids(&c, &sql, &plan.params, req.pattern.nodes.len())?;
        let wall = timer.elapsed().as_secs_f64() * 1000.0;
        let after = usage()?;
        if iteration == 0 || iteration > job.warmup {
            let scale = if cfg!(target_os = "macos") { 1 } else { 1024 };
            samples.push(
                json!({"wallMs":wall,"userMs":ms(after.ru_utime)-ms(before.ru_utime),
                "systemMs":ms(after.ru_stime)-ms(before.ru_stime),"rssBytes":rss()?,
                "peakBytes":after.ru_maxrss*scale,"majorFaults":after.ru_majflt-before.ru_majflt}),
            );
        }
        ensure!(
            rows.len() == job.expected,
            "Expected {} tuples, got {}",
            job.expected,
            rows.len()
        );
        rows.sort_unstable();
        let hash = format!("{:x}", Sha256::digest(serde_json::to_vec(&rows)?));
        ensure!(
            digest.as_ref().is_none_or(|prev| prev == &hash),
            "Inconsistent Rust tuples"
        );
        digest = Some(hash);
    }
    Ok(
        json!({"openMs":open_ms,"openRssBytes":open_rss,"first":samples.remove(0),"samples":samples,"digest":digest}),
    )
}
