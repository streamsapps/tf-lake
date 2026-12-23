use anyhow::{Context, Result, ensure};
use duckdb_neo::{
    Parameters, QueryParameter,
    connection::Connection,
    environment::{Environment, StorageLocation},
    instance::Instance,
    query_result::QueryResult,
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, fs, path::Path};

#[derive(Deserialize)]
pub struct Edge {
    pub kind: String,
    pub pairs: Vec<(String, String)>,
}

/// One Text-Fabric section level (otext sectionTypes/sectionFeatures).
#[derive(Deserialize, Clone)]
pub struct Section {
    #[serde(rename = "type")]
    pub kind: String,
    pub feature: String,
    #[serde(rename = "kind")]
    pub data_type: String,
}

/// A nuberea.structural-graph/2 profile (mirrors `profile` in contract.ts).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub profile: String,
    pub contract: String,
    pub version: String,
    pub commercial: bool,
    pub relation: String,
    pub index: String,
    pub slot_type: String,
    pub sections: Vec<Section>,
    pub parent: Option<String>,
    pub keys: BTreeMap<String, Vec<String>>,
    pub fields: BTreeMap<String, BTreeMap<String, String>>,
    pub edges: BTreeMap<String, Edge>,
}

fn table(name: &str) -> bool {
    name.split_once('.').is_some_and(|(schema, table)| {
        [schema, table].iter().all(|part| {
            part.bytes()
                .next()
                .is_some_and(|b| b == b'_' || b.is_ascii_lowercase())
                && part
                    .bytes()
                    .all(|b| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit())
        })
    })
}

impl Profile {
    /// Keys certified on a node type: every node and each of its slots share the value.
    pub fn keys(&self, kind: &str) -> &[String] {
        self.keys.get(kind).map_or(&[], Vec::as_slice)
    }

    pub fn field(&self, kind: &str, field: &str) -> Result<&str> {
        self.fields
            .get(kind)
            .and_then(|fields| fields.get(field))
            .map(String::as_str)
            .with_context(|| format!("unsupported_feature: {field} is not registered on {kind}"))
    }
}

pub struct Lake {
    pub db: Instance,
    pub key: String,
    pub snapshot: String,
    pub profiles: BTreeMap<String, Profile>,
    /// Profile names in release order, as published.
    pub order: Vec<String>,
    pub metadata: Value,
    /// Serve profiles whose licence excludes commercial use (for example CC BY-NC 4.0).
    pub noncommercial: bool,
}

impl Lake {
    pub fn open(root: &Path, noncommercial: bool) -> Result<Self> {
        let manifest: Value = serde_json::from_slice(&fs::read(root.join("active.json"))?)?;
        let key = manifest["key"]
            .as_str()
            .context("Missing catalog key")?
            .to_owned();
        ensure!(
            key.len() == 36 && key.bytes().all(|x| x == b'-' || x.is_ascii_hexdigit()),
            "Invalid catalog key"
        );
        let snapshot = manifest["snapshot"]
            .as_str()
            .context("Missing snapshot")?
            .parse::<u64>()?
            .to_string();
        let path = root.join(&key).join("catalog.duckdb").canonicalize()?;
        let db = Environment::new()?.open(StorageLocation::InMemory)?;
        let c = db.connect()?;
        for sql in [
            "SET threads=4",
            "SET memory_limit='1GB'",
            "SET max_temp_directory_size='512MB'",
            "LOAD ducklake",
        ] {
            c.execute(sql, Parameters::None)?;
        }
        let escaped = path
            .to_str()
            .context("Expected a UTF-8 path")?
            .replace('\'', "''");
        c.execute(
            format!(
                "ATTACH 'ducklake:{escaped}' AS nuberea (READ_ONLY, AUTOMATIC_MIGRATION FALSE)"
            ),
            Parameters::None,
        )?;
        let metadata = manifest["profiles"].clone();
        let digest = format!("{:x}", Sha256::digest(serde_json::to_vec(&metadata)?));
        let sql = format!(
            "SELECT count(*) FROM nuberea.main.release AT (VERSION => {snapshot})
            WHERE catalog_key=? AND descriptor_digest=? AND version()='v2.0.1'
            AND EXISTS (SELECT 1 FROM nuberea.snapshots() WHERE snapshot_id={snapshot})"
        );
        ensure!(
            ids(
                &c,
                &sql,
                &[Param::Text(key.clone()), Param::Text(digest)],
                1
            )? == [[1]],
            "version_unavailable: unexpected DuckDB version, catalog descriptor or snapshot"
        );
        let profiles: BTreeMap<String, Profile> = serde_json::from_value(metadata.clone())?;
        for (name, p) in &profiles {
            ensure!(
                &p.profile == name
                    && p.contract == "nuberea.structural-graph/2"
                    && table(&p.relation)
                    && table(&p.index)
                    && p.sections.len() <= 3,
                "Invalid profile {name}"
            );
        }
        let order = metadata
            .as_object()
            .context("Missing profiles")?
            .keys()
            .cloned()
            .collect();
        Ok(Self {
            db,
            key,
            snapshot,
            profiles,
            order,
            metadata,
            noncommercial,
        })
    }

    /// Profiles this server may serve; non-commercial ones only when opened for that use.
    pub fn visible(&self) -> impl Iterator<Item = (&String, &Profile)> {
        self.order
            .iter()
            .map(|name| (name, &self.profiles[name]))
            .filter(|(_, p)| p.commercial || self.noncommercial)
    }

    pub fn profile(&self, corpus: &str) -> Result<&Profile> {
        self.visible()
            .find(|(name, _)| *name == corpus)
            .map(|(_, p)| p)
            .with_context(|| {
                format!("version_unavailable: Corpus {corpus} is not available here; use syntax_describe")
            })
    }

    pub fn source(&self, p: &Profile) -> String {
        format!("nuberea.{} AT (VERSION => {})", p.relation, self.snapshot)
    }

    pub fn slots(&self, p: &Profile) -> String {
        format!("nuberea.{} AT (VERSION => {})", p.index, self.snapshot)
    }
}

#[derive(Clone)]
pub enum Param {
    Text(String),
    Int(i64),
}

fn query<'a>(c: &'a Connection, sql: &str, params: &[Param]) -> Result<QueryResult<'a>> {
    let args: Vec<&dyn QueryParameter> = params
        .iter()
        .map(|v| match v {
            Param::Text(s) => s as &dyn QueryParameter,
            Param::Int(n) => n as &dyn QueryParameter,
        })
        .collect();
    Ok(c.query(sql, Parameters::positional(&args))?)
}

pub fn ids(c: &Connection, sql: &str, params: &[Param], width: usize) -> Result<Vec<Vec<i64>>> {
    let mut rows = Vec::new();
    let mut result = query(c, sql, params)?;
    while let Some(chunk) = result.next_chunk()? {
        let start = rows.len();
        rows.resize_with(start + chunk.row_count()?, || Vec::with_capacity(width));
        for col in 0..width {
            let reader = chunk.get_vector_at::<i64>(col)?.reader()?;
            for (row, value) in rows[start..].iter_mut().zip(reader.iter()) {
                row.push(*value.context("NULL in node tuple")?);
            }
        }
    }
    Ok(rows)
}

/// Node tuples (`width` BIGINT columns) followed by `extra` VARCHAR columns per row.
pub fn ids_and_text(
    c: &Connection,
    sql: &str,
    params: &[Param],
    width: usize,
    extra: usize,
) -> Result<Vec<(Vec<i64>, Vec<String>)>> {
    let mut rows: Vec<(Vec<i64>, Vec<String>)> = Vec::new();
    let mut result = query(c, sql, params)?;
    while let Some(chunk) = result.next_chunk()? {
        let start = rows.len();
        rows.resize_with(start + chunk.row_count()?, || {
            (Vec::with_capacity(width), Vec::with_capacity(extra))
        });
        for col in 0..width {
            let reader = chunk.get_vector_at::<i64>(col)?.reader()?;
            for (row, value) in rows[start..].iter_mut().zip(reader.iter()) {
                row.0.push(*value.context("NULL in node tuple")?);
            }
        }
        for col in width..width + extra {
            let reader = chunk.get_vector_at::<String>(col)?.reader()?;
            for (row, value) in rows[start..].iter_mut().zip(reader.iter()) {
                row.1.push(value.context("NULL prune key")?.to_owned());
            }
        }
    }
    Ok(rows)
}

pub fn json_rows(c: &Connection, sql: &str, params: &[Param]) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    let mut result = query(c, sql, params)?;
    while let Some(chunk) = result.next_chunk()? {
        for value in chunk.get_vector_at::<String>(0)?.reader()?.iter() {
            rows.push(serde_json::from_str(value.context("Missing JSON result")?)?);
        }
    }
    Ok(rows)
}
