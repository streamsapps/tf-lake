use crate::db::{Param, Profile, Section};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

// Field order is the contract's (zod) key order: cursor hashes serialize the parsed pattern.
#[derive(Deserialize, Serialize)]
pub struct Node {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(rename = "where", skip_serializing_if = "Option::is_none")]
    filter: Option<Filter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quantifiers: Option<Vec<Quantifier>>,
}
/// Text-Fabric quantifiers on an atom; inside them the atom's ID is the only outer one visible.
#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Quantifier {
    Without { pattern: Pattern },
    Where { pattern: Pattern, have: Pattern },
    With { alternatives: Vec<Pattern> },
}
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum Filter {
    All {
        all: Vec<Filter>,
    },
    Any {
        any: Vec<Filter>,
    },
    Condition {
        field: String,
        op: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        value: Option<Value>,
    },
}
/// Conditions on the values of a valued edge (Text-Fabric `-e=v>`).
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum EdgeFilter {
    All { all: Vec<EdgeFilter> },
    Condition { op: String, value: Value },
}
#[derive(Deserialize, Serialize)]
struct Relation {
    from: String,
    to: String,
    op: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    direction: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<EdgeFilter>,
    #[serde(skip_serializing_if = "Option::is_none")]
    distance: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    to_field: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    compare: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ignore: Option<String>,
}

/// Constraints that never join two variables on their own (mirrors `unconnected` in contract.ts).
const UNCONNECTED: [&str; 6] = [
    "different_node",
    "different_slots",
    "disjoint",
    "precedes",
    "canonical_precedes",
    "feature",
];
/// Mirrors `limits` in contract.ts.
const FILTERS: usize = 32;
const ATOMS: usize = 24;

fn comparison(op: &str) -> Result<&'static str> {
    Ok(match op {
        "eq" => "=",
        "ne" => "<>",
        "lt" => "<",
        "gt" => ">",
        _ => bail!("invalid_pattern: unsupported comparison"),
    })
}
#[derive(Deserialize, Serialize)]
pub struct Pattern {
    pub nodes: Vec<Node>,
    relations: Vec<Relation>,
}
/// Section levels 1-3 as book/chapter/verse whatever the corpus calls them, or as a section list.
#[derive(Deserialize, Serialize)]
pub struct Scope {
    #[serde(skip_serializing_if = "Option::is_none")]
    book: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chapter: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    verse: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    section: Option<Vec<Value>>,
    #[serde(rename = "match", default = "overlap")]
    mode: String,
}
fn overlap() -> String {
    "overlap".to_owned()
}

#[derive(Deserialize)]
pub struct Request {
    pub corpus: String,
    pub version: String,
    pub pattern: Pattern,
    pub scope: Option<Scope>,
    #[serde(rename = "return")]
    pub output: Output,
    pub limit: Option<usize>,
    pub cursor: Option<String>,
}
#[derive(Deserialize)]
pub struct Output {
    pub mode: String,
    pub unit: String,
    pub measure: Option<String>,
    pub of: Option<String>,
    #[serde(default)]
    pub include_bindings: bool,
    #[serde(default)]
    pub include_text: bool,
}

fn has_regex(f: &Filter) -> bool {
    match f {
        Filter::All { all: c } | Filter::Any { any: c } => c.iter().any(has_regex),
        Filter::Condition { op, .. } => op == "regex",
    }
}

fn edge_regex(f: &EdgeFilter) -> bool {
    match f {
        EdgeFilter::All { all } => all.iter().any(edge_regex),
        EdgeFilter::Condition { op, .. } => op == "regex",
    }
}

fn subpatterns(q: &Quantifier) -> Vec<&Pattern> {
    match q {
        Quantifier::Without { pattern } => vec![pattern],
        Quantifier::Where { pattern, have } => vec![pattern, have],
        Quantifier::With { alternatives } => alternatives.iter().collect(),
    }
}

/// DuckDB reports a malformed RE2 pattern only as an Invalid Input Error at execution.
pub fn uses_regex(pattern: &Pattern) -> bool {
    pattern.nodes.iter().any(|n| {
        n.filter.as_ref().is_some_and(has_regex)
            || n.quantifiers
                .iter()
                .flatten()
                .any(|q| subpatterns(q).into_iter().any(uses_regex))
    }) || pattern
        .relations
        .iter()
        .any(|r| r.ignore.is_some() || r.value.as_ref().is_some_and(edge_regex))
}

pub struct Plan {
    pub sql: String,
    pub params: Vec<Param>,
    pub unit: usize,
    /// The prune key when the match projects `prune<i>` for every variable (see `prune_key`).
    pub prune: Option<Section>,
}

/// The top section feature when every slot carries it as a certified key (Macula `book_id`, the
/// layout partition); mirrors `pruneKey` in compiler.ts.
pub fn prune_key(p: &Profile) -> Option<&Section> {
    p.sections
        .first()
        .filter(|top| p.keys(&p.slot_type).contains(&top.feature))
}

/// Text-Fabric section levels requested by a scope, typed by the profile's section features.
fn levels<'a>(scope: &'a Scope, p: &'a Profile) -> Result<Vec<(&'a Section, &'a Value, usize)>> {
    let values: Vec<&Value> = match &scope.section {
        Some(values) => values.iter().collect(),
        None => {
            ensure!(
                scope.verse.is_none() || scope.chapter.is_some(),
                "invalid_pattern: verse requires chapter"
            );
            [&scope.book, &scope.chapter, &scope.verse]
                .into_iter()
                .flatten()
                .collect()
        }
    };
    ensure!(
        values.len() <= p.sections.len(),
        "invalid_pattern: {} has {} section levels",
        p.profile,
        p.sections.len()
    );
    values
        .into_iter()
        .zip(&p.sections)
        .enumerate()
        .map(|(i, (value, level))| {
            let integer = level.data_type == "BIGINT";
            ensure!(
                if integer {
                    value.is_i64()
                } else {
                    value.is_string()
                },
                "invalid_pattern: {} ({}) values are {}",
                level.kind,
                level.feature,
                if integer { "integers" } else { "text" }
            );
            Ok((level, value, i + 1))
        })
        .collect()
}

fn param(value: &Value) -> Param {
    match value {
        Value::String(s) => Param::Text(s.clone()),
        _ => Param::Int(value.as_i64().unwrap_or_default()),
    }
}

/// The SQL names of a relation's two ends: their types, their aliases in this match, their scans.
struct Ends<'e> {
    left: &'e str,
    right: &'e str,
    a: &'e str,
    b: &'e str,
    scan_a: &'e str,
    scan_b: &'e str,
}

/// The matches of one (sub-)pattern: the scan bound to each node, and the SELECT of `id<i>` columns.
struct Matches {
    names: Vec<String>,
    sql: String,
    root: usize,
}

/// Builds the match SQL (mirrors `matchPlan` in compiler.ts). Parameters are numbered (`$k`):
/// quantifier sub-patterns put SQL inside scans that are built later.
struct Builder<'a> {
    p: &'a Profile,
    source: &'a str,
    slots: &'a str,
    scope: Option<&'a Scope>,
    params: Vec<Param>,
    ctes: Vec<String>,
    leaves: usize,
    atoms: usize,
    subs: usize,
}

impl Builder<'_> {
    fn bind(&mut self, param: Param) -> String {
        self.params.push(param);
        format!("${}", self.params.len())
    }

    fn leaf(&mut self) -> Result<()> {
        self.leaves += 1;
        ensure!(self.leaves <= FILTERS, "invalid_pattern: too many filters");
        Ok(())
    }

    /// One placeholder per value (a list for `in`), typed by the field or edge.
    fn values(&mut self, value: &Value, data_type: &str, what: &str) -> Result<Vec<String>> {
        let values = value
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_else(|| std::slice::from_ref(value));
        values
            .iter()
            .map(|v| {
                let param = match (data_type, v) {
                    ("VARCHAR", Value::String(s)) => Param::Text(s.clone()),
                    ("BIGINT", _) => {
                        Param::Int(v.as_i64().context("invalid_pattern: expected integer")?)
                    }
                    _ => bail!("invalid_pattern: {what} requires {data_type}"),
                };
                Ok(self.bind(param))
            })
            .collect()
    }

    fn predicate(&mut self, f: &Filter, kind: &str) -> Result<String> {
        match f {
            Filter::All { all: children } | Filter::Any { any: children } => {
                let sep = if matches!(f, Filter::All { .. }) {
                    " AND "
                } else {
                    " OR "
                };
                let parts = children
                    .iter()
                    .map(|v| self.predicate(v, kind))
                    .collect::<Result<Vec<_>>>()?;
                Ok(format!("({})", parts.join(sep)))
            }
            Filter::Condition { field, op, value } => {
                self.leaf()?;
                let p = self.p;
                let data_type = p.field(kind, field)?;
                let column = format!("\"{field}\"");
                match op.as_str() {
                    "exists" => return Ok(format!("{column} IS NOT NULL")),
                    "missing" => return Ok(format!("{column} IS NULL")),
                    "regex" => {
                        // Text-Fabric `f~re`: unanchored search on a present string value (RE2 syntax).
                        ensure!(
                            data_type == "VARCHAR",
                            "invalid_pattern: only text features support regex"
                        );
                        let Some(Value::String(re)) = value else {
                            bail!("invalid_pattern: regex requires a string");
                        };
                        let re = self.bind(Param::Text(re.clone()));
                        return Ok(format!("regexp_matches({column}, {re})"));
                    }
                    "gt" | "lt" => ensure!(
                        data_type == "BIGINT",
                        "invalid_pattern: comparisons require integers"
                    ),
                    _ => {}
                }
                let value = value.as_ref().context("invalid_pattern: missing value")?;
                let marks = self.values(value, data_type, field)?;
                Ok(match op.as_str() {
                    "eq" => format!("{column} = {}", marks[0]),
                    // Text-Fabric `f#v` also matches nodes without a value.
                    "ne" => format!("({column} IS NULL OR {column} <> {})", marks[0]),
                    "lt" => format!("{column} < {}", marks[0]),
                    "gt" => format!("{column} > {}", marks[0]),
                    "in" => format!("{column} IN ({})", marks.join(",")),
                    _ => bail!("invalid_pattern: unsupported filter"),
                })
            }
        }
    }

    /// Text-Fabric `-e=v>` etc. on the `value` of a valued edge's struct `e`.
    fn edge_value(&mut self, f: &EdgeFilter, data_type: &str, key: &str) -> Result<String> {
        match f {
            EdgeFilter::All { all } => {
                let parts = all
                    .iter()
                    .map(|c| self.edge_value(c, data_type, key))
                    .collect::<Result<Vec<_>>>()?;
                Ok(format!("({})", parts.join(" AND ")))
            }
            EdgeFilter::Condition { op, value } => {
                self.leaf()?;
                if op == "regex" {
                    ensure!(
                        data_type == "VARCHAR",
                        "invalid_pattern: only text edge values support regex"
                    );
                    let Value::String(re) = value else {
                        bail!("invalid_pattern: regex requires a string");
                    };
                    let re = self.bind(Param::Text(re.clone()));
                    return Ok(format!("regexp_matches(e.value, {re})"));
                }
                let marks = self.values(value, data_type, key)?;
                ensure!(
                    matches!(op.as_str(), "eq" | "ne" | "in") || data_type == "BIGINT",
                    "invalid_pattern: comparisons require integers"
                );
                Ok(match op.as_str() {
                    "eq" => format!("e.value = {}", marks[0]),
                    "ne" => format!("(e.value IS NULL OR e.value <> {})", marks[0]),
                    "lt" => format!("e.value < {}", marks[0]),
                    "gt" => format!("e.value > {}", marks[0]),
                    "in" => format!("e.value IN ({})", marks.join(",")),
                    _ => bail!("invalid_pattern: unsupported edge filter"),
                })
            }
        }
    }

    /// Keep SQL text and numbered parameters together.
    fn equalities(
        &mut self,
        levels: &[(&Section, &Value, usize)],
        column: impl Fn(&Section, usize) -> String,
    ) -> String {
        levels
            .iter()
            .map(|(level, value, i)| {
                let mark = self.bind(param(value));
                format!("{} = {mark}", column(level, *i))
            })
            .collect::<Vec<_>>()
            .join(" AND ")
    }

    fn scoped(&mut self, scope: &Scope, kind: &str) -> Result<String> {
        let (p, source, index) = (self.p, self.source, self.slots);
        let levels = levels(scope, p)?;
        let slot_keys = p.keys(&p.slot_type);
        // Certified slot keys filter slots directly; otherwise resolve sections in the slot index.
        let direct = levels
            .iter()
            .all(|(l, _, _)| slot_keys.contains(&l.feature));
        let feature = |l: &Section, _: usize| format!("\"{}\"", l.feature);
        let requested = |b: &mut Self| {
            if direct {
                let slot = b.bind(Param::Text(p.slot_type.clone()));
                let on_slots = b.equalities(&levels, feature);
                format!("SELECT __tf_node k FROM {source} WHERE __tf_otype = {slot} AND {on_slots}")
            } else {
                let by_index = b.equalities(&levels, |_, i| format!("s{i}"));
                format!("SELECT slot k FROM {index} WHERE {by_index}")
            }
        };
        if kind == p.slot_type {
            return Ok(if direct {
                self.equalities(&levels, feature)
            } else {
                format!("__tf_node IN ({})", requested(self))
            });
        }
        // A key certified on the unit type and its slots prunes candidates before membership.
        let pruned: Vec<_> = levels
            .iter()
            .filter(|(l, _, _)| p.keys(kind).contains(&l.feature) && slot_keys.contains(&l.feature))
            .copied()
            .collect();
        let mut tests = Vec::new();
        if !pruned.is_empty() {
            tests.push(self.equalities(&pruned, feature));
        }
        let member = self.bind(Param::Text(kind.to_owned()));
        // The same keys prune the members scan (and its partitions).
        let members = if pruned.is_empty() {
            String::new()
        } else {
            format!(" AND {}", self.equalities(&pruned, feature))
        };
        let wanted = requested(self);
        let having = if scope.mode == "within" {
            "HAVING count(*) = max(needed)"
        } else {
            ""
        };
        tests.push(format!("__tf_node IN (SELECT member_id FROM (
      SELECT __tf_node member_id,__tf_slot_count needed,unnest(__tf_slots) k FROM {source} WHERE __tf_otype={member}{members}
      ) members JOIN ({wanted}) requested USING (k)
      GROUP BY member_id {having})"));
        Ok(tests.join(" AND "))
    }

    /// One scan per atom: its type, filters, the scope (on the unit) and its quantifiers.
    fn scan(&mut self, name: &str, n: &Node, scoped: bool) -> Result<()> {
        self.atoms += 1;
        ensure!(
            self.atoms <= ATOMS,
            "invalid_pattern: too many atoms in the pattern and its quantifiers"
        );
        ensure!(
            self.p.fields.contains_key(&n.kind),
            "invalid_pattern: unknown type"
        );
        let mut tests = vec![format!(
            "__tf_otype = {}",
            self.bind(Param::Text(n.kind.clone()))
        )];
        if let Some(f) = &n.filter {
            tests.push(self.predicate(f, &n.kind)?);
        }
        if let Some(scope) = self.scope.filter(|_| scoped) {
            tests.push(self.scoped(scope, &n.kind)?);
        }
        let source = self.source;
        let tests = tests.join(" AND ");
        match n.quantifiers.as_deref() {
            None | Some([]) => self
                .ctes
                .push(format!("{name} AS (SELECT * FROM {source} WHERE {tests})")),
            Some(quantifiers) => {
                let base = format!("{name}_q");
                self.ctes
                    .push(format!("{base} AS (SELECT * FROM {source} WHERE {tests})"));
                let checks = quantifiers
                    .iter()
                    .map(|q| self.quantifier(n, &base, q))
                    .collect::<Result<Vec<_>>>()?;
                self.ctes.push(format!(
                    "{name} AS (SELECT * FROM {base} WHERE {})",
                    checks.join(" AND ")
                ));
            }
        }
        Ok(())
    }

    /// Text-Fabric quantifiers as sets of the atom's candidates, from sub-patterns that start with
    /// the atom (bound to its unquantified scan). Only the atom's own ID is visible inside them.
    fn quantifier(&mut self, n: &Node, base: &str, q: &Quantifier) -> Result<String> {
        let tag = format!("q{}", self.subs);
        self.subs += 1;
        let parent = Node {
            id: n.id.clone(),
            kind: n.kind.clone(),
            filter: None,
            quantifiers: None,
        };
        let given = [base.to_owned()];
        fn with<'n>(parent: &'n Node, nodes: &'n [Node]) -> Vec<&'n Node> {
            std::iter::once(parent).chain(nodes).collect()
        }
        let with_parent = |nodes| with(&parent, nodes);
        Ok(match q {
            Quantifier::Without { pattern } => {
                let relations: Vec<_> = pattern.relations.iter().collect();
                let m = self.bindings(
                    &with_parent(&pattern.nodes),
                    &relations,
                    &given,
                    &n.id,
                    &tag,
                    &[],
                )?;
                format!("__tf_node NOT IN (SELECT id0 FROM ({}))", m.sql)
            }
            Quantifier::Where { pattern, have } => {
                // Every match of the /where/ part extends to a match of /where/ and /have/ together.
                let nodes = with_parent(&pattern.nodes);
                let relations: Vec<_> = pattern.relations.iter().collect();
                let all =
                    self.bindings(&nodes, &relations, &given, &n.id, &format!("{tag}w"), &[])?;
                let both: Vec<_> = nodes.iter().copied().chain(&have.nodes).collect();
                let relations: Vec<_> = relations.into_iter().chain(&have.relations).collect();
                let have = self.bindings(
                    &both,
                    &relations,
                    &all.names,
                    &n.id,
                    &format!("{tag}h"),
                    &[],
                )?;
                let columns = (0..all.names.len())
                    .map(|i| format!("id{i}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                format!(
                    "__tf_node NOT IN (SELECT id0 FROM (SELECT {columns} FROM ({})
          EXCEPT SELECT {columns} FROM ({})))",
                    all.sql, have.sql
                )
            }
            Quantifier::With { alternatives } => {
                let parts = alternatives
                    .iter()
                    .enumerate()
                    .map(|(i, o)| {
                        let relations: Vec<_> = o.relations.iter().collect();
                        let m = self.bindings(
                            &with_parent(&o.nodes),
                            &relations,
                            &given,
                            &n.id,
                            &format!("{tag}a{i}"),
                            &[],
                        )?;
                        Ok(format!("SELECT id0 FROM ({})", m.sql))
                    })
                    .collect::<Result<Vec<_>>>()?;
                format!("__tf_node IN ({})", parts.join(" UNION "))
            }
        })
    }

    /// The matches of `nodes` under `relations`, as columns `id<i>`. The first `given.len()` nodes
    /// are bound to existing scans; the others get their own. Every node must reach `root`
    /// structurally. The top-level pattern has an empty `tag`, the unit as root and the scope.
    fn bindings(
        &mut self,
        nodes: &[&Node],
        relations: &[&Relation],
        given: &[String],
        root: &str,
        tag: &str,
        projection: &[String],
    ) -> Result<Matches> {
        let mut ids = HashMap::new();
        for (i, n) in nodes.iter().enumerate() {
            ensure!(
                ids.insert(n.id.as_str(), i).is_none(),
                "invalid_pattern: duplicate node ID"
            );
        }
        let index = |id: &str| {
            ids.get(id)
                .copied()
                .context("invalid_pattern: unknown variable")
        };
        let top = index(root)?;
        // Scans are CTEs; `alias` names a node within this match (a sub-pattern rebinds its parent's scan).
        let alias: Vec<String> = (0..nodes.len()).map(|i| format!("{tag}n{i}")).collect();
        let mut names = Vec::new();
        for (i, n) in nodes.iter().enumerate() {
            if let Some(name) = given.get(i) {
                names.push(name.clone());
            } else {
                self.scan(&alias[i], n, tag.is_empty() && i == top)?;
                names.push(alias[i].clone());
            }
        }
        let mut from: Vec<String> = names
            .iter()
            .zip(&alias)
            .map(|(name, a)| {
                if name == a {
                    name.clone()
                } else {
                    format!("{name} {a}")
                }
            })
            .collect();
        let mut tests = Vec::new();
        // Feature comparisons, `disjoint` and `canonical_precedes` never connect variables; applied
        // above a LIMIT (see compiler.ts).
        let mut late = Vec::new();
        let mut neighbors = vec![Vec::new(); nodes.len()];
        for (k, r) in relations.iter().enumerate() {
            let i = index(&r.from)?;
            let j = index(&r.to)?;
            if !UNCONNECTED.contains(&r.op.as_str()) {
                neighbors[i].push(j);
                neighbors[j].push(i);
            }
            let ends = Ends {
                left: &nodes[i].kind,
                right: &nodes[j].kind,
                a: &alias[i],
                b: &alias[j],
                scan_a: &names[i],
                scan_b: &names[j],
            };
            let test = self.relation(r, &format!("{tag}link{k}"), &ends, &mut from)?;
            if r.op == "canonical_precedes" {
                // `from` never starts after `to`: a cheap join condition (see compiler.ts).
                tests.push(format!(
                    "{}.__tf_first_slot <= {}.__tf_first_slot",
                    alias[i], alias[j]
                ));
            }
            if matches!(r.op.as_str(), "feature" | "disjoint" | "canonical_precedes") {
                late.push(test);
            } else {
                tests.push(test);
            }
        }
        let mut reached = HashSet::new();
        let mut stack = vec![top];
        while let Some(i) = stack.pop() {
            if reached.insert(i) {
                stack.extend(neighbors[i].iter().copied());
            }
        }
        ensure!(
            reached.len() == nodes.len(),
            "invalid_pattern: disconnected structural pattern"
        );
        let mut select: Vec<String> = alias
            .iter()
            .enumerate()
            .map(|(i, a)| format!("{a}.__tf_node AS id{i}"))
            .collect();
        select.extend(projection.iter().cloned());
        if tag.is_empty() {
            select.push(format!("{}.__tf_first_slot AS start_slot", alias[top]));
        }
        select.extend(
            late.iter()
                .enumerate()
                .map(|(k, c)| format!("({c}) AS late{k}")),
        );
        let filter = if tests.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", tests.join(" AND "))
        };
        let structural = format!(
            "SELECT {} FROM {}{filter}",
            select.join(", "),
            from.join(", ")
        );
        let sql = if late.is_empty() {
            structural
        } else {
            let columns: Vec<String> = (0..late.len()).map(|k| format!("late{k}")).collect();
            format!(
                "SELECT * EXCLUDE ({}) FROM ({structural} LIMIT 9223372036854775807) WHERE {}",
                columns.join(", "),
                columns.join(" AND ")
            )
        };
        Ok(Matches {
            names,
            sql,
            root: top,
        })
    }

    fn relation(
        &mut self,
        r: &Relation,
        link: &str,
        e: &Ends,
        from: &mut Vec<String>,
    ) -> Result<String> {
        let p = self.p;
        let (left, right, a, b) = (e.left, e.right, e.a, e.b);
        let (scan_a, scan_b) = (e.scan_a, e.scan_b);
        let x = format!("{a}.__tf_node");
        let y = format!("{b}.__tf_node");
        let s = format!("{a}.__tf_slots");
        let t = format!("{b}.__tf_slots");
        let join = format!("{link}.src = {x} AND {link}.dst = {y}");
        Ok(match r.op.as_str() {
            "same_node" => format!("{x} = {y}"),
            "different_node" => format!("{x} <> {y}"),
            "same_slots" => format!("{a}.__tf_first_slot = {b}.__tf_first_slot AND {s} = {t}"),
            "different_slots" => format!("{s} <> {t}"),
            "disjoint" => format!("NOT list_has_any({s}, {t})"),
            "same_first_slot" | "same_last_slot" | "same_boundary" | "immediately_precedes" => {
                // Text-Fabric proximity (`=k:` `:k=` `:k:` `<k:`): at most `distance` slots apart.
                let k = r.distance.unwrap_or(0);
                let near = |u: &str, v: &str| {
                    if k > 0 {
                        format!("{v} BETWEEN {u} - {k} AND {u} + {k}")
                    } else {
                        format!("{u} = {v}")
                    }
                };
                let first = near(
                    &format!("{a}.__tf_first_slot"),
                    &format!("{b}.__tf_first_slot"),
                );
                let last = near(
                    &format!("{a}.__tf_last_slot"),
                    &format!("{b}.__tf_last_slot"),
                );
                match r.op.as_str() {
                    "same_first_slot" => first,
                    "same_last_slot" => last,
                    // A band join on first slots; DuckDB would otherwise pair one bound of each
                    // slot in an IEJoin.
                    "same_boundary" if k > 0 => {
                        format!("{first} AND abs({a}.__tf_last_slot - {b}.__tf_last_slot) <= {k}")
                    }
                    "same_boundary" => format!("{first} AND {last}"),
                    _ => near(
                        &format!("{a}.__tf_last_slot + 1"),
                        &format!("{b}.__tf_first_slot"),
                    ),
                }
            }
            "feature" => {
                // Text-Fabric `.f=g.` etc.: types must agree; values must be present except for `.f#g.`.
                let field = r
                    .field
                    .as_deref()
                    .context("invalid_pattern: missing field")?;
                let other = r.to_field.as_deref().unwrap_or(field);
                let kind = p.field(left, field)?;
                ensure!(
                    kind == p.field(right, other)?,
                    "invalid_pattern: {field} and {other} have different types"
                );
                let compare = r.compare.as_deref().unwrap_or_default();
                let (u, v) = (format!("{a}.\"{field}\""), format!("{b}.\"{other}\""));
                let present = format!("{u} IS NOT NULL AND {v} IS NOT NULL");
                if let Some(ignore) = &r.ignore {
                    // `.f~re~g.`: equal once every match of re is removed from both values.
                    ensure!(
                        compare == "eq",
                        "invalid_pattern: ignore only applies to eq comparisons"
                    );
                    ensure!(
                        kind == "VARCHAR",
                        "invalid_pattern: only text features support regex comparisons"
                    );
                    let re = self.bind(Param::Text(ignore.clone()));
                    format!(
                        "{present} AND regexp_replace({u}, {re}, '', 'g') = regexp_replace({v}, {re}, '', 'g')"
                    )
                } else if compare == "ne" {
                    // TF: a missing value is unequal to any value, and to another missing value.
                    // Context-Fabric 0.6.0 deviates and requires both values.
                    format!("({u} IS NULL OR {v} IS NULL OR {u} <> {v})")
                } else {
                    format!("{present} AND {u} {} {v}", comparison(compare)?)
                }
            }
            "precedes" => format!("{a}.__tf_last_slot < {b}.__tf_first_slot"),
            "canonical_precedes" => {
                // Text-Fabric canonical order: slot sequences, an embedder before what it starts
                // with; on equal slots, types by descending mean slot count, then node number.
                let tie = if left == right {
                    format!("{x} < {y}")
                } else {
                    let source = self.source;
                    let (l, m) = (
                        self.bind(Param::Text(left.to_owned())),
                        self.bind(Param::Text(right.to_owned())),
                    );
                    format!("coalesce((SELECT CASE WHEN l.m > r.m THEN true WHEN l.m < r.m THEN false END
            FROM (SELECT avg(__tf_slot_count) m FROM {source} WHERE __tf_otype = {l}) l,
              (SELECT avg(__tf_slot_count) m FROM {source} WHERE __tf_otype = {m}) r), {x} < {y})")
                };
                let end = "9223372036854775807";
                format!(
                    "CASE WHEN {s} = {t} THEN {tie} ELSE list_append({s}, {end}) < list_append({t}, {end}) END"
                )
            }
            "parent_of" | "edge" => {
                let key = if r.op == "edge" {
                    r.name
                        .as_deref()
                        .context("invalid_pattern: missing edge name")?
                } else {
                    p.parent
                        .as_deref()
                        .context("invalid_pattern: no parent edge; use edge")?
                };
                let edge = p.edges.get(key).context("invalid_pattern: unknown edge")?;
                let links = |tail: &str, head: &str| {
                    edge.pairs
                        .iter()
                        .any(|(f, t)| f.as_str() == tail && t.as_str() == head)
                };
                let either = r.op == "edge" && r.direction.as_deref() == Some("either");
                let forward = links(left, right);
                let backward = either && links(right, left);
                ensure!(forward || backward, "invalid_pattern: wrong edge endpoints");
                let value = match r.value.as_ref().filter(|_| r.op == "edge") {
                    Some(f) => {
                        let data_type = match edge.kind.as_str() {
                            "integer" => "BIGINT",
                            "text" => "VARCHAR",
                            _ => bail!("invalid_pattern: edge {key} has no values"),
                        };
                        Some(self.edge_value(f, data_type, key)?)
                    }
                    None => None,
                };
                let list = if edge.kind == "link" {
                    format!("\"{key}\"")
                } else {
                    format!("list_transform(\"{key}\",lambda e: e.target)")
                };
                if forward && !backward && value.is_none() {
                    from.push(format!(
                        "(SELECT __tf_node src,unnest({list}) dst FROM {scan_a}) {link}"
                    ));
                    return Ok(join);
                }
                // Pairs (src, dst) from the edges of `node`, which is src when `out`. UNION matches
                // by position. An edge in either direction is one pair, also where both exist.
                let pairs = |node: &str, out: bool| match &value {
                    Some(cond) => format!(
                        "SELECT {} FROM (SELECT __tf_node, unnest(\"{key}\") AS e FROM {node}) WHERE {cond}",
                        if out {
                            "__tf_node AS src, e.target AS dst"
                        } else {
                            "e.target AS src, __tf_node AS dst"
                        }
                    ),
                    None if out => {
                        format!("SELECT __tf_node AS src, unnest({list}) AS dst FROM {node}")
                    }
                    None => format!("SELECT unnest({list}) AS src, __tf_node AS dst FROM {node}"),
                };
                let mut branches = Vec::new();
                if forward {
                    branches.push(pairs(scan_a, true));
                }
                if backward {
                    branches.push(pairs(scan_b, false));
                }
                from.push(format!("({}) {link}", branches.join(" UNION ")));
                join
            }
            "contains" => {
                ensure!(
                    left != p.slot_type,
                    "invalid_pattern: slot cannot contain nodes"
                );
                // Keys certified on both endpoint types (every member slot shares the value) join exactly.
                let shared: Vec<_> = p
                    .keys(left)
                    .iter()
                    .filter(|k| p.keys(right).contains(k))
                    .map(|k| format!("{a}.\"{k}\"={b}.\"{k}\""))
                    .collect();
                if !shared.is_empty() {
                    let exact = if right == p.slot_type {
                        format!("list_contains({s},{y})")
                    } else {
                        format!("list_has_all({s},{t})")
                    };
                    format!("{} AND {x}<>{y} AND {exact}", shared.join(" AND "))
                } else if right == p.slot_type {
                    from.push(format!(
                        "(SELECT __tf_node src,unnest(__tf_slots) dst FROM {scan_a}) {link}"
                    ));
                    join
                } else {
                    from.push(format!("(SELECT l.src,r.dst FROM (SELECT __tf_node src,unnest(__tf_slots) k FROM {scan_a}) l
                 JOIN (SELECT __tf_node dst,__tf_slot_count size_needed,unnest(__tf_slots) k FROM {scan_b}) r USING(k)
                 GROUP BY l.src,r.dst HAVING count(*)=max(r.size_needed)) {link}"));
                    if left == right {
                        format!("{join} AND {x}<>{y}")
                    } else {
                        join
                    }
                }
            }
            "overlaps" => {
                from.push(format!("(SELECT DISTINCT l.src,r.dst FROM (SELECT __tf_node src,unnest(__tf_slots) k FROM {scan_a}) l
              JOIN (SELECT __tf_node dst,unnest(__tf_slots) k FROM {scan_b}) r USING(k)) {link}"));
                join
            }
            _ => bail!("invalid_pattern: unsupported relation"),
        })
    }
}

/// `paged` adds the prune-key projection that search pages use to read evidence by partition.
pub fn compile(req: &Request, p: &Profile, source: &str, slots: &str, paged: bool) -> Result<Plan> {
    ensure!(
        req.version == p.version,
        "version_unavailable: use syntax_describe for the active release"
    );
    let nodes = &req.pattern.nodes;
    // Directed edges can span partitions, so only key-certified types qualify.
    let prune = prune_key(p)
        .filter(|key| {
            paged
                && req.output.mode != "count"
                && nodes.iter().all(|n| p.keys(&n.kind).contains(&key.feature))
        })
        .cloned();
    let projection: Vec<String> = prune.as_ref().map_or(Vec::new(), |key| {
        (0..nodes.len())
            .map(|i| format!("n{i}.\"{}\" AS prune{i}", key.feature))
            .collect()
    });
    let mut builder = Builder {
        p,
        source,
        slots,
        scope: req.scope.as_ref(),
        params: Vec::new(),
        ctes: Vec::new(),
        leaves: 0,
        atoms: 0,
        subs: 0,
    };
    let all: Vec<&Node> = nodes.iter().collect();
    let relations: Vec<&Relation> = req.pattern.relations.iter().collect();
    let matches = builder.bindings(&all, &relations, &[], &req.output.unit, "", &projection)?;
    Ok(Plan {
        sql: format!("WITH {} {}", builder.ctes.join(", "), matches.sql),
        params: builder.params,
        unit: matches.root,
        prune,
    })
}
