use crate::{
    compiler::{self, Plan, Request},
    db::{Lake, Param, Profile, ids, ids_and_text, json_rows},
    template,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use duckdb_neo::connection::Connection;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap};

pub struct Contract {
    pub spec: Value,
    search: jsonschema::Validator,
    describe: jsonschema::Validator,
}
impl Contract {
    pub fn load() -> Result<Self> {
        let spec: Value = serde_json::from_str(include_str!("../target/contract.json"))?;
        let search = jsonschema::validator_for(&spec["search"])?;
        let describe = jsonschema::validator_for(&spec["describe"])?;
        Ok(Self {
            spec,
            search,
            describe,
        })
    }
    /// A template pattern is parsed against the corpus profile, then held to the same schema.
    pub fn parse(&self, args: &Value, lake: &Lake) -> Result<Request> {
        ensure!(
            self.search.is_valid(args),
            "invalid_pattern: request does not match syntax_search schema"
        );
        let Some(template) = args["pattern"].as_str() else {
            return serde_json::from_value(args.clone())
                .context("invalid_pattern: invalid search value");
        };
        let p = lake.profile(args["corpus"].as_str().unwrap_or_default())?;
        ensure!(
            args["version"].as_str() == Some(p.version.as_str()),
            "version_unavailable: use syntax_describe for the active release"
        );
        let mut resolved = args.clone();
        resolved["pattern"] = template::parse(template, p)?;
        ensure!(
            self.search.is_valid(&resolved),
            "invalid_pattern: template exceeds the pattern limits"
        );
        serde_json::from_value(resolved).context("invalid_pattern: invalid search value")
    }
    pub fn describe(&self, lake: &Lake, c: &Connection, args: &Value) -> Result<Value> {
        ensure!(
            self.describe.is_valid(args),
            "invalid_pattern: request does not match syntax_describe schema"
        );
        let Some(corpus) = args["corpus"].as_str() else {
            ensure!(
                args["type"].is_null() && args["field"].is_null(),
                "invalid_pattern: missing corpus"
            );
            let list: Vec<_> = lake
                .visible()
                .map(|(k, _)| {
                    let m = &lake.metadata[k];
                    json!({"corpus":k,"version":m["version"],"slotType":m["slotType"],
                        "licence":m["licence"],"attribution":m["attribution"]})
                })
                .collect();
            return Ok(json!({"snapshot":lake.snapshot,"corpora":list}));
        };
        let p = lake.profile(corpus)?;
        let m = &lake.metadata[corpus];
        let mut info = json!({"corpus":corpus,"version":p.version,"snapshot":lake.snapshot,
            "licence":m["licence"],"attribution":m["attribution"]});
        let kind = args["type"].as_str();
        if let Some(k) = kind {
            ensure!(
                p.fields.contains_key(k),
                "invalid_pattern: unknown node type"
            );
        }
        if let Some(field) = args["field"].as_str() {
            let k = kind.context("invalid_pattern: field discovery requires a type")?;
            p.field(k, field)?;
            let sql=format!("SELECT to_json(struct_pack(feature_value:=v::VARCHAR,frequency:=n::VARCHAR))::VARCHAR
              FROM (SELECT \"{field}\" v,count(*) n FROM {} WHERE __tf_otype=? AND \"{field}\" IS NOT NULL
                GROUP BY 1 ORDER BY 2 DESC,1 LIMIT ?)",lake.source(p));
            let values = json_rows(
                c,
                &sql,
                &[
                    Param::Text(k.into()),
                    Param::Int(args["limit"].as_i64().unwrap_or(10)),
                ],
            )?;
            info["field"] = json!(field);
            info["type"] = json!(k);
            info["values"] = json!(values);
        } else {
            for key in [
                "dataset", "contract", "nodes", "slots", "slotType", "sections", "parent", "edges",
            ] {
                info[key] = m[key].clone();
            }
            info["fields"] = match kind {
                Some(k) => json!({(k):m["fields"][k]}),
                None => m["fields"].clone(),
            };
            info["filters"] = self.spec["filters"].clone();
            info["limits"] = self.spec["limits"].clone();
            info["operators"] = self.spec["operators"].clone();
        }
        Ok(info)
    }
}

fn count(
    req: &Request,
    plan: Plan,
    (source, index): (&str, &str),
    p: &Profile,
    c: &Connection,
    mut info: Value,
) -> Result<Value> {
    let out = &req.output;
    ensure!(
        req.cursor.is_none(),
        "invalid_pattern: counts are not paged"
    );
    let measure = out
        .measure
        .as_deref()
        .context("invalid_pattern: missing measure")?;
    let sql = if measure == "verses" {
        let i = req
            .pattern
            .nodes
            .iter()
            .position(|n| Some(&n.id) == out.of.as_ref())
            .context("invalid_pattern: verse count needs a valid of")?;
        ensure!(
            !p.sections.is_empty(),
            "invalid_pattern: this corpus has no sections to count"
        );
        info["of"] = json!(out.of);
        // Verses are the lowest section level, whatever the corpus calls it.
        if req.pattern.nodes[i].kind == p.slot_type {
            format!(
                "WITH hits AS ({}) SELECT count(DISTINCT section) FROM {index} WHERE slot IN (SELECT id{i} FROM hits)",
                plan.sql
            )
        } else {
            format!("WITH hits AS ({}),covered AS (SELECT unnest(__tf_slots) slot FROM {source} WHERE __tf_node IN (SELECT id{i} FROM hits))
            SELECT count(DISTINCT section) FROM {index} WHERE slot IN (SELECT slot FROM covered)",plan.sql)
        }
    } else {
        ensure!(
            out.of.is_none(),
            "invalid_pattern: of only valid for verse counts"
        );
        let expr = if measure == "units" {
            format!("DISTINCT id{}", plan.unit)
        } else {
            "*".to_owned()
        };
        format!("SELECT count({expr}) FROM ({})", plan.sql)
    };
    let n = ids(c, &sql, &plan.params, 1)?
        .first()
        .context("Missing count")?[0];
    info["count"] = if n > 9_007_199_254_740_991 {
        json!(n.to_string())
    } else {
        json!(n)
    };
    info["exact"] = json!(true);
    info["measure"] = json!(measure);
    Ok(info)
}

fn key_hash(lake: &Lake, source: &str, req: &Request) -> Result<String> {
    let out = &req.output;
    let mut target = json!({"mode":out.mode,"unit":out.unit,"include_text":out.include_text});
    if out.mode == "units" {
        target["include_bindings"] = json!(out.include_bindings);
    }
    let key = json!([
        lake.key,
        source,
        req.corpus,
        req.version,
        req.pattern,
        req.scope,
        target
    ]);
    Ok(B64.encode(Sha256::digest(serde_json::to_vec(&key)?)))
}

fn seek(cursor: &str, hash: &str, keys: &[String], params: &mut Vec<Param>) -> Result<String> {
    let data: Value = serde_json::from_slice(&B64.decode(cursor)?)?;
    let values = data["key"].as_array().context("missing cursor key")?;
    ensure!(
        data["query"] == hash && values.len() == keys.len(),
        "wrong release or pattern"
    );
    let mut marks = Vec::new();
    for item in values {
        let raw = item.as_str().context("invalid key")?;
        ensure!(
            raw.len() <= 18
                && !raw.is_empty()
                && !raw.starts_with('0')
                && raw.bytes().all(|b| b.is_ascii_digit()),
            "invalid cursor value"
        );
        params.push(Param::Int(raw.parse()?));
        // The match numbers its parameters.
        marks.push(format!("${}", params.len()));
    }
    Ok(format!(
        "WHERE row({}) > row({})",
        keys.join(","),
        marks.join(",")
    ))
}

/// Restricts evidence reads to the partitions of the page's prune-key values.
type Prune<'a> = Option<(&'a str, &'a [Param])>;

fn in_list(prune: Prune, column: &str) -> String {
    prune.map_or(String::new(), |(_, values)| {
        format!("{column} IN ({}) AND ", vec!["?"; values.len()].join(","))
    })
}

fn evidence(
    c: &Connection,
    p: &Profile,
    source: &str,
    kinds: &[&str],
    ids: &BTreeSet<i64>,
    prune: Prune,
) -> Result<HashMap<i64, Value>> {
    let fields: BTreeSet<_> = kinds
        .iter()
        .flat_map(|kind| p.fields[*kind].keys())
        .collect();
    let columns = fields
        .iter()
        .map(|k| format!("\"{k}\":=\"{k}\"::VARCHAR"))
        .collect::<Vec<_>>()
        .join(",");
    let sql = format!(
        "SELECT to_json(struct_pack(id:=__tf_node::VARCHAR,kind:=__tf_otype,
        slots:=__tf_slots::VARCHAR[],features:=struct_pack({columns})))::VARCHAR
        FROM {source} WHERE {}__tf_node IN ({})",
        in_list(prune, &format!("\"{}\"", prune.map_or("", |(f, _)| f))),
        vec!["?"; ids.len()].join(",")
    );
    let mut params: Vec<Param> = prune.map_or(Vec::new(), |(_, v)| v.to_vec());
    params.extend(ids.iter().map(|&id| Param::Int(id)));
    let mut all = HashMap::new();
    for mut row in json_rows(c, &sql, &params)? {
        let id = row["id"].as_str().context("Missing node ID")?.parse()?;
        let kind = row["kind"].take();
        let allowed = &p.fields[kind.as_str().context("Missing type")?];
        row["features"]
            .as_object_mut()
            .context("Missing features")?
            .retain(|k, _| allowed.contains_key(k));
        let item = row.as_object_mut().context("Invalid evidence")?;
        item.remove("kind");
        item.insert("type".into(), kind);
        all.insert(id, row);
    }
    ensure!(all.len() == ids.len(), "Incomplete evidence");
    Ok(all)
}

/// The slot index carries each slot's section heading and the text node it renders in.
fn leaves(
    c: &Connection,
    (source, index): (&str, &str),
    units: &BTreeSet<i64>,
    prune: Prune,
) -> Result<HashMap<i64, Value>> {
    // The prune key is section level 1, so it is `s1` in the slot index.
    let sql = format!(
        "SELECT to_json(struct_pack(slot:=slot,ref:=ref,text_node:=text_node,text_first:=text_first,
        text_last:=text_last,text:=text))::VARCHAR FROM {index} WHERE {}slot IN (
        SELECT unnest(__tf_slots) FROM {source} WHERE {}__tf_node IN ({}))",
        in_list(prune, "s1"),
        in_list(prune, &format!("\"{}\"", prune.map_or("", |(f, _)| f))),
        vec!["?"; units.len()].join(",")
    );
    let values: Vec<Param> = prune.map_or(Vec::new(), |(_, v)| v.to_vec());
    let mut params = values.clone();
    params.extend(values);
    params.extend(units.iter().map(|&n| Param::Int(n)));
    let rows = json_rows(c, &sql, &params)?;
    rows.into_iter()
        .map(|row| Ok((row["slot"].as_i64().context("Missing slot ID")?, row)))
        .collect()
}

fn context(
    row: &mut Value,
    unit: &Value,
    tokens: &HashMap<i64, Value>,
    render: bool,
) -> Result<()> {
    let mut text = String::new();
    let mut refs = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut rendered = None;
    let mut previous = None;
    for slot in unit["slots"].as_array().context("Missing slots")? {
        let id = slot.as_str().context("Invalid slot")?.parse::<i64>()?;
        let leaf = tokens.get(&id).context("Missing evidence slot")?;
        if let Some(reference) = leaf["ref"].as_str()
            && seen.insert(reference)
        {
            refs.push(reference);
        }
        // Render each text node once, in slot order; mark gaps between non-adjacent nodes.
        let node = leaf["text_node"].as_i64();
        if !render || node.is_none() || node == rendered {
            continue;
        }
        let first = leaf["text_first"].as_i64().context("Missing text span")?;
        if previous.is_some_and(|last: i64| last + 1 != first) {
            text.push_str(" […] ");
        }
        text.push_str(leaf["text"].as_str().unwrap_or_default());
        rendered = node;
        previous = Some(leaf["text_last"].as_i64().context("Missing text span")?);
    }
    row["refs"] = json!(refs);
    if render {
        row["text"] = json!(text.trim_end());
    }
    Ok(())
}

pub fn search(lake: &Lake, c: &Connection, req: &Request) -> Result<Value> {
    match run_search(lake, c, req) {
        Err(error)
            if compiler::uses_regex(&req.pattern)
                && format!("{error:#}").contains("Invalid Input Error") =>
        {
            bail!("invalid_pattern: invalid regular expression (RE2 syntax)")
        }
        result => result,
    }
}

fn run_search(lake: &Lake, c: &Connection, req: &Request) -> Result<Value> {
    let p = lake.profile(&req.corpus)?;
    let source = lake.source(p);
    let index = lake.slots(p);
    let mut plan = compiler::compile(req, p, &source, &index, true)?;
    let out = &req.output;
    let m = &lake.metadata[&req.corpus];
    let mut info = json!({"corpus":req.corpus,"version":p.version,"snapshot":lake.snapshot,"mode":out.mode,
        "unit":out.unit,"licence":m["licence"],"attribution":m["attribution"]});
    if out.mode == "count" {
        return count(req, plan, (&source, &index), p, c, info);
    }
    let nodes = &req.pattern.nodes;
    let unit = plan.unit;
    let units = out.mode == "units";
    let only_unit = units && !out.include_bindings;
    let vars = if only_unit {
        vec![unit]
    } else {
        (0..nodes.len()).collect()
    };
    let unit_pos = if only_unit { 1 } else { 1 + unit };
    let cols = vars
        .iter()
        .map(|i| format!("id{i}"))
        .collect::<Vec<_>>()
        .join(",");
    let mut order = vec!["start_slot".to_owned(), format!("id{unit}")];
    let mut positions = vec![0, unit_pos];
    if !units {
        for &i in &vars {
            if i != unit {
                order.push(format!("id{i}"));
                positions.push(1 + i);
            }
        }
    }
    let hash = key_hash(lake, &source, req)?;
    let after = match &req.cursor {
        Some(cursor) => seek(cursor, &hash, &order, &mut plan.params)
            .context("invalid_pattern: invalid cursor")?,
        None => String::new(),
    };
    let witness = if units && !only_unit {
        format!("QUALIFY row_number() OVER (PARTITION BY id{unit} ORDER BY {cols})=1")
    } else {
        String::new()
    };
    let limit = req.limit.unwrap_or(50);
    let distinct = if only_unit { "DISTINCT " } else { "" };
    let pruned: String = match plan.prune {
        Some(_) => vars.iter().map(|i| format!(",prune{i}::VARCHAR")).collect(),
        None => String::new(),
    };
    plan.params.push(Param::Int((limit + 1) as i64));
    let sql = format!(
        "SELECT {distinct}start_slot,{cols}{pruned} FROM ({}) {after} {witness} ORDER BY {} LIMIT ${}",
        plan.sql,
        order.join(","),
        plan.params.len()
    );
    let extra = if plan.prune.is_some() { vars.len() } else { 0 };
    let (hits, keys): (Vec<_>, Vec<_>) =
        ids_and_text(c, &sql, &plan.params, vars.len() + 1, extra)?
            .into_iter()
            .unzip();
    let page = &hits[..limit.min(hits.len())];
    let values: Vec<Param> = match &plan.prune {
        Some(key) => keys[..page.len()]
            .iter()
            .flatten()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|v| {
                Ok(if key.data_type == "BIGINT" {
                    Param::Int(v.parse()?)
                } else {
                    Param::Text(v.clone())
                })
            })
            .collect::<Result<_>>()?,
        None => Vec::new(),
    };
    let prune = plan
        .prune
        .as_ref()
        .map(|key| (key.feature.as_str(), values.as_slice()));
    let mut rows = Vec::new();
    if !page.is_empty() {
        let all = page
            .iter()
            .flat_map(|hit| hit[1..].iter().copied())
            .collect();
        let selected = page.iter().map(|hit| hit[unit_pos]).collect();
        let kinds = vars
            .iter()
            .map(|&i| nodes[i].kind.as_str())
            .collect::<Vec<_>>();
        let data = evidence(c, p, &source, &kinds, &all, prune)?;
        let tokens = leaves(c, (&source, &index), &selected, prune)?;
        let mut bytes = serde_json::to_vec(&info)?.len() + 2048;
        for hit in page {
            let mut row = json!({"nodes":{},"evidence":{}});
            for (&v, id) in vars.iter().zip(&hit[1..]) {
                let name = &nodes[v].id;
                row["nodes"][name] = json!(id.to_string());
                row["evidence"][name] = data[id].clone();
            }
            context(&mut row, &data[&hit[unit_pos]], &tokens, out.include_text)?;
            if !witness.is_empty() {
                row["binding_kind"] = json!("witness");
            }
            bytes += serde_json::to_vec(&row)?.len() + 1;
            if bytes > 256 * 1024 {
                ensure!(
                    !rows.is_empty(),
                    "budget_exceeded: evidence exceeds page budget"
                );
                break;
            }
            rows.push(row);
        }
        info["byte_limited"] = json!(rows.len() < page.len());
    }
    let more = rows.len() < hits.len();
    if more {
        let last = &hits[rows.len() - 1];
        let key = positions
            .iter()
            .map(|&i| last[i].to_string())
            .collect::<Vec<_>>();
        info["cursor"] = json!(B64.encode(serde_json::to_vec(&json!({"query":hash,"key":key}))?));
    }
    info["returned"] = json!(rows.len());
    info["has_more"] = json!(more);
    info["rows"] = Value::Array(rows);
    Ok(info)
}
