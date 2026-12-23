//! Text-Fabric search templates as a front end for JSON patterns (mirrors `src/template.ts`).
//! Anything outside the supported syntax is `invalid_pattern`, never guessed.

use anyhow::{Result, bail};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub const CHARS: usize = 8192;
pub const DEPTH: usize = 4;
/// JavaScript's largest safe integer, as the TypeScript engine accepts.
const MAX_SAFE: u64 = 9_007_199_254_740_991;

const KEYWORDS: [&str; 6] = ["/where/", "/have/", "/without/", "/with/", "/or/", "/-/"];
const OP_START: &str = ".#&|[]<>:=-";

/// The part of a profile the front end needs to type feature and edge values.
pub trait Schema {
    fn field_kind(&self, kind: &str, field: &str) -> Option<&str>;
    fn edge_kind(&self, name: &str) -> Option<&str>;
    fn has_type(&self, kind: &str) -> bool;
}

impl Schema for crate::db::Profile {
    fn field_kind(&self, kind: &str, field: &str) -> Option<&str> {
        self.fields.get(kind)?.get(field).map(String::as_str)
    }
    fn edge_kind(&self, name: &str) -> Option<&str> {
        self.edges.get(name).map(|e| e.kind.as_str())
    }
    fn has_type(&self, kind: &str) -> bool {
        self.fields.contains_key(kind)
    }
}

fn fail<T>(no: usize, message: impl std::fmt::Display) -> Result<T> {
    bail!("invalid_pattern: Template line {no}: {message}")
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `^[A-Za-z_][A-Za-z0-9_]{0,63}$`
fn is_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && s.len() <= 64
        && chars.all(is_word)
}

/// `^_[0-9]+$`: reserved for unnamed atoms.
fn is_generated(s: &str) -> bool {
    s.strip_prefix('_')
        .is_some_and(|d| !d.is_empty() && d.bytes().all(|b| b.is_ascii_digit()))
}

/// `^-?[0-9]+$`
fn is_integer(s: &str) -> bool {
    let digits = s.strip_prefix('-').unwrap_or(s);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn is_op(t: &str) -> bool {
    t.chars().next().is_some_and(|c| OP_START.contains(c)) && t != "." && t != ".."
}

fn is_endpoint(t: &str) -> bool {
    t == ".." || is_name(t)
}

enum Kind {
    Keyword(String),
    Relation(String, String, String),
    Lonely(String),
    Atom(Option<String>, String, Vec<String>),
    Features(Vec<String>),
}

struct Line {
    no: usize,
    indent: usize,
    kind: Kind,
}

/// Split on unescaped white space; escapes stay in the tokens for the value parsers.
fn tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\\'
            && let Some(next) = chars.next()
        {
            current.push(c);
            current.push(next);
        } else if c.is_whitespace() {
            if !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
        } else {
            current.push(c);
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn classify(raw: &str, no: usize) -> Result<Option<Line>> {
    let text = raw.trim_start();
    let indent = raw[..raw.len() - text.len()].chars().count();
    if text.is_empty() || text.starts_with('%') {
        return Ok(None);
    }
    let trimmed = text.trim_end();
    let line = |kind| Ok(Some(Line { no, indent, kind }));
    if KEYWORDS.contains(&trimmed) {
        return line(Kind::Keyword(trimmed.to_owned()));
    }
    let mut t = tokens(text);
    if t.len() == 3 && is_op(&t[1]) && !is_op(&t[0]) {
        if !is_endpoint(&t[0]) || !is_endpoint(&t[2]) {
            return fail(
                no,
                format!("Relation endpoints must be atom names or ..: {trimmed}"),
            );
        }
        let to = t.pop().unwrap_or_default();
        let op = t.pop().unwrap_or_default();
        let from = t.pop().unwrap_or_default();
        return line(Kind::Relation(from, op, to));
    }
    if is_op(&t[0]) {
        let op = t.remove(0);
        if t.is_empty() {
            return line(Kind::Lonely(op));
        }
        let atom = t.remove(0);
        return line(Kind::Atom(Some(op), atom, t));
    }
    if !t[0].contains(['=', '#', '<', '>', '~', '*']) {
        let atom = t.remove(0);
        return line(Kind::Atom(None, atom, t));
    }
    line(Kind::Features(t))
}

/// Values after = and #: escaped space, tab, newline, | and backslash.
fn unescape(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('\\', Some(&next)) if " \\|tn".contains(next) => {
                chars.next();
                out.push(match next {
                    't' => '\t',
                    'n' => '\n',
                    other => other,
                });
            }
            _ => out.push(c),
        }
    }
    out
}

/// Regular expressions keep their escapes, except an escaped space.
fn unescape_regex(text: &str) -> String {
    text.replace("\\ ", " ")
}

fn alternatives(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        if c == '\\'
            && let Some(next) = chars.next()
        {
            current.push(c);
            current.push(next);
        } else if c == '|' {
            out.push(std::mem::take(&mut current));
        } else {
            current.push(c);
        }
    }
    out.push(current);
    out.iter().map(|v| unescape(v)).collect()
}

fn typed(no: usize, kind: Option<&str>, value: String, what: &str) -> Result<Value> {
    if kind != Some("BIGINT") {
        return Ok(Value::String(value));
    }
    match value.parse::<i64>() {
        Ok(n) if is_integer(&value) && n.unsigned_abs() <= MAX_SAFE => Ok(json!(n)),
        _ => fail(no, format!("{what} needs an integer, not \"{value}\"")),
    }
}

/// The value part of a node or edge feature spec: `=a|b`, `#a|b`, `~re`, `<n`, `>n`.
fn leaves(no: usize, spec: &str, kind: Option<&str>, what: &str) -> Result<Vec<Value>> {
    let mut chars = spec.chars();
    let op = chars.next();
    let rest = chars.as_str();
    match op {
        Some(op @ ('=' | '#')) if !rest.is_empty() => {
            let mut values = Vec::new();
            for v in alternatives(rest) {
                values.push(typed(no, kind, v, what)?);
            }
            if op == '#' {
                return Ok(values
                    .into_iter()
                    .map(|value| json!({ "op": "ne", "value": value }))
                    .collect());
            }
            Ok(vec![if values.len() == 1 {
                json!({ "op": "eq", "value": values[0] })
            } else {
                json!({ "op": "in", "value": values })
            }])
        }
        Some('~') if !rest.is_empty() => {
            if kind == Some("BIGINT") {
                return fail(
                    no,
                    format!("{what} is an integer; regular expressions need text"),
                );
            }
            Ok(vec![
                json!({ "op": "regex", "value": unescape_regex(rest) }),
            ])
        }
        Some(op @ ('<' | '>')) if is_integer(rest) => {
            if kind == Some("VARCHAR") {
                return fail(no, format!("{what} is text; < and > need integers"));
            }
            let value = typed(no, Some("BIGINT"), rest.to_owned(), what)?;
            Ok(vec![
                json!({ "op": if op == '<' { "lt" } else { "gt" }, "value": value }),
            ])
        }
        _ => fail(no, format!("Unrecognized condition \"{spec}\" on {what}")),
    }
}

fn condition(no: usize, spec: &str, kind: &str, schema: &dyn Schema) -> Result<Vec<Value>> {
    let split = spec.find(|c: char| !is_word(c)).unwrap_or(spec.len());
    let (field, rest) = spec.split_at(split);
    if !is_name(field) {
        return fail(no, format!("Unrecognized feature condition \"{spec}\""));
    }
    match rest {
        "" => return Ok(vec![json!({ "field": field, "op": "exists" })]),
        "#" => return Ok(vec![json!({ "field": field, "op": "missing" })]),
        "*" => return Ok(Vec::new()),
        _ => {}
    }
    let mut out = Vec::new();
    for leaf in leaves(no, rest, schema.field_kind(kind, field), field)? {
        let mut c = Map::new();
        c.insert("field".into(), json!(field));
        if let Value::Object(leaf) = leaf {
            c.extend(leaf);
        }
        out.push(Value::Object(c));
    }
    Ok(out)
}

fn combine(mut parts: Vec<Value>) -> Option<Value> {
    match parts.len() {
        0 => None,
        1 => parts.pop(),
        _ => Some(json!({ "all": parts })),
    }
}

fn slot_op(op: &str) -> Option<(&'static str, bool)> {
    Some(match op {
        "=" => ("same_node", false),
        "#" => ("different_node", false),
        "==" => ("same_slots", false),
        "##" => ("different_slots", false),
        "&&" => ("overlaps", false),
        "||" => ("disjoint", false),
        "[[" => ("contains", false),
        "]]" => ("contains", true),
        "<<" => ("precedes", false),
        ">>" => ("precedes", true),
        "<:" => ("immediately_precedes", false),
        ":>" => ("immediately_precedes", true),
        "=:" => ("same_first_slot", false),
        ":=" => ("same_last_slot", false),
        "::" => ("same_boundary", false),
        "<" => ("canonical_precedes", false),
        ">" => ("canonical_precedes", true),
        _ => return None,
    })
}

/// Proximity: `=k:` `:k=` `:k:` `<k:` `:k>` (k slots at most).
fn near(op: &str) -> Option<(&'static str, bool, &str)> {
    const FORMS: [(char, char, &str, bool); 5] = [
        ('=', ':', "same_first_slot", false),
        (':', '=', "same_last_slot", false),
        (':', ':', "same_boundary", false),
        ('<', ':', "immediately_precedes", false),
        (':', '>', "immediately_precedes", true),
    ];
    let mut chars = op.chars();
    let (first, last) = (chars.next()?, chars.next_back()?);
    let k = chars.as_str();
    if k.is_empty() || !k.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    FORMS
        .iter()
        .find(|(a, b, _, _)| *a == first && *b == last)
        .map(|&(_, _, name, swap)| (name, swap, k))
}

fn pair(from: &str, op: &str, to: &str, swap: bool) -> Map<String, Value> {
    let (from, to) = if swap { (to, from) } else { (from, to) };
    let mut r = Map::new();
    r.insert("from".into(), json!(from));
    r.insert("op".into(), json!(op));
    r.insert("to".into(), json!(to));
    r
}

/// One relation token between two node IDs; `from` and `to` are in template order.
fn relation(no: usize, op: &str, from: &str, to: &str, schema: &dyn Schema) -> Result<Value> {
    if let Some((name, swap)) = slot_op(op) {
        return Ok(Value::Object(pair(from, name, to, swap)));
    }
    if let Some((name, swap, k)) = near(op) {
        let mut r = pair(from, name, to, swap);
        match k.parse::<u64>() {
            Ok(0) => {}
            Ok(k) if k <= MAX_SAFE => {
                r.insert("distance".into(), json!(k));
            }
            _ => return fail(no, format!("Distance too large in {op}")),
        }
        return Ok(Value::Object(r));
    }
    if op.len() > 2 && op.starts_with('.') && op.ends_with('.') {
        return comparison(no, &op[1..op.len() - 1], from, to);
    }
    let chars: Vec<char> = op.chars().collect();
    if chars.len() >= 3 {
        let (start, end) = (chars[0], chars[chars.len() - 1]);
        let middle = &chars[1..chars.len() - 1];
        let split = middle
            .iter()
            .position(|&c| !is_word(c))
            .unwrap_or(middle.len());
        if matches!(start, '-' | '<')
            && matches!(end, '-' | '>')
            && split > 0
            && !(start == '-' && end == '-')
        {
            let name: String = middle[..split].iter().collect();
            let spec: String = middle[split..].iter().collect();
            let mut r = pair(from, "edge", to, start == '<' && end == '-');
            r.insert("name".into(), json!(name));
            if start == '<' && end == '>' {
                r.insert("direction".into(), json!("either"));
            }
            if !spec.is_empty() && spec != "*" {
                let kind = schema.edge_kind(&name);
                if kind == Some("link") {
                    return fail(no, format!("Edge {name} has no values"));
                }
                let typed = match kind {
                    Some("integer") => Some("BIGINT"),
                    Some("text") => Some("VARCHAR"),
                    _ => None,
                };
                let parts = leaves(no, &spec, typed, &format!("edge {name}"))?;
                if let Some(value) = combine(parts) {
                    r.insert("value".into(), value);
                }
            }
            return Ok(Value::Object(r));
        }
    }
    fail(no, format!("Unsupported relation \"{op}\""))
}

/// `.f.`, `.f=g.`, `.f#g.`, `.f<g.`, `.f>g.` and `.f~re~g.` (equal after removing what re matches).
fn comparison(no: usize, body: &str, from: &str, to: &str) -> Result<Value> {
    let unsupported = || fail(no, format!("Unsupported feature comparison \".{body}.\""));
    let (field, other, compare, ignore) = if let Some(tilde) = body.find('~') {
        let last = body.rfind('~').unwrap_or(tilde);
        if last == tilde {
            return unsupported();
        }
        let ignore = &body[tilde + 1..last];
        if ignore.is_empty() {
            return fail(
                no,
                "An empty regular expression in .f~re~g. changes nothing; use .f=g.",
            );
        }
        (&body[..tilde], &body[last + 1..], "eq", Some(ignore))
    } else if let Some(at) = body.find(['=', '#', '<', '>']) {
        let compare = match &body[at..=at] {
            "=" => "eq",
            "#" => "ne",
            "<" => "lt",
            _ => "gt",
        };
        (&body[..at], &body[at + 1..], compare, None)
    } else {
        (body, body, "eq", None)
    };
    if !is_name(field) || !is_name(other) {
        return unsupported();
    }
    let mut r = pair(from, "feature", to, false);
    r.insert("field".into(), json!(field));
    r.insert("compare".into(), json!(compare));
    if other != field {
        r.insert("to_field".into(), json!(other));
    }
    if let Some(ignore) = ignore {
        r.insert("ignore".into(), json!(ignore));
    }
    Ok(Value::Object(r))
}

struct Atom {
    id: String,
    kind: String,
    name: Option<String>,
    no: usize,
    specs: Vec<String>,
    quantifiers: Vec<Value>,
}

#[derive(Clone, Copy)]
struct Frame {
    indent: usize,
    atom: usize,
}

struct Pending {
    no: usize,
    op: String,
    from: String,
    to: String,
}

struct Scope {
    atoms: Vec<usize>,
    /// Names visible in this scope: own atoms, the quantified atom (and `..`), names of a /where/ part.
    names: HashMap<String, usize>,
    relations: Vec<Value>,
    pending: Vec<Pending>,
}

impl Scope {
    fn new(names: HashMap<String, usize>) -> Self {
        Scope {
            atoms: Vec::new(),
            names,
            relations: Vec::new(),
            pending: Vec::new(),
        }
    }
}

struct Parser<'a> {
    lines: Vec<Line>,
    schema: &'a dyn Schema,
    atoms: Vec<Atom>,
    at: usize,
}

const CLOSERS: [&str; 3] = ["/have/", "/or/", "/-/"];
const OPENERS: [&str; 3] = ["/without/", "/where/", "/with/"];

impl Parser<'_> {
    fn parse(mut self) -> Result<Value> {
        let mut scope = Scope::new(HashMap::new());
        self.body(&mut scope, Vec::new(), None, 0)?;
        if let Some(line) = self.lines.get(self.at) {
            return match &line.kind {
                Kind::Keyword(word) => fail(
                    line.no,
                    format!("{word} without an open quantifier at this indentation"),
                ),
                _ => fail(line.no, "Unexpected line"),
            };
        }
        if scope.atoms.is_empty() {
            bail!("invalid_pattern: A template needs at least one atom");
        }
        self.finish(scope)
    }

    fn id(&self, atom: usize) -> &str {
        &self.atoms[atom].id
    }

    /// Parse lines into `scope` until a keyword at `stop` (the enclosing quantifier's indentation).
    /// `stack` holds open atoms by indentation; a quantifier body starts with the quantified atom on it.
    fn body(
        &mut self,
        scope: &mut Scope,
        mut stack: Vec<Frame>,
        stop: Option<usize>,
        depth: usize,
    ) -> Result<Vec<Frame>> {
        let mut attach: Option<usize> = None;
        let mut features = false;
        while let Some(line) = self.lines.get(self.at) {
            let (no, indent) = (line.no, line.indent);
            if stop.is_some_and(|s| indent < s) {
                return fail(
                    no,
                    "Quantifier templates must be indented at least as far as their keywords",
                );
            }
            match &line.kind {
                Kind::Keyword(word) => {
                    if Some(indent) == stop && CLOSERS.contains(&word.as_str()) {
                        return Ok(stack);
                    }
                    if !OPENERS.contains(&word.as_str()) {
                        return fail(
                            no,
                            format!("{word} without an open quantifier at this indentation"),
                        );
                    }
                    if Some(indent) == stop {
                        return fail(
                            no,
                            "Indent a quantifier inside a quantifier template deeper than the enclosing keywords",
                        );
                    }
                    let Some(atom) = attach.filter(|&a| {
                        stack
                            .last()
                            .is_some_and(|f| f.atom == a && f.indent == indent)
                    }) else {
                        return fail(
                            no,
                            "A quantifier must directly follow its atom, at the same indentation",
                        );
                    };
                    if depth + 1 > DEPTH {
                        return fail(no, format!("Quantifiers nest at most {DEPTH} deep"));
                    }
                    self.quantifier(atom, indent, depth + 1)?;
                    features = false;
                    continue;
                }
                _ => self.at += 1,
            }
            let line = &self.lines[self.at - 1];
            match &line.kind {
                Kind::Features(specs) => {
                    let Some(atom) = attach.filter(|_| features) else {
                        return fail(
                            no,
                            "A feature line must follow an atom or another feature line",
                        );
                    };
                    let specs = specs.clone();
                    self.atoms[atom].specs.extend(specs);
                    continue;
                }
                Kind::Relation(from, op, to) => {
                    attach = None;
                    features = false;
                    scope.pending.push(Pending {
                        no,
                        op: op.clone(),
                        from: from.clone(),
                        to: to.clone(),
                    });
                    continue;
                }
                Kind::Lonely(op) => {
                    attach = None;
                    features = false;
                    // `op` alone: the preceding atom at this indentation relates to its parent.
                    // Indentation strictly increases along the stack, so that atom is the frame here.
                    let Some(i) = stack
                        .iter()
                        .position(|f| f.indent == indent)
                        .filter(|&i| i >= 1)
                    else {
                        return fail(
                            no,
                            "A lone relation needs a preceding atom at its indentation inside a parent",
                        );
                    };
                    let op = op.clone();
                    let r = relation(
                        no,
                        &op,
                        self.id(stack[i].atom),
                        self.id(stack[i - 1].atom),
                        self.schema,
                    )?;
                    scope.relations.push(r);
                    continue;
                }
                Kind::Atom(op, atom, specs) => {
                    let (op, atom, specs) = (op.clone(), atom.clone(), specs.clone());
                    // Pop deeper or equal frames; the last popped one at this indentation is the sibling.
                    let mut sibling = None;
                    while let Some(frame) = stack.last().copied().filter(|f| f.indent >= indent) {
                        stack.pop();
                        if frame.indent > indent && stack.is_empty() {
                            return fail(no, "Inconsistent indentation");
                        }
                        if frame.indent == indent {
                            sibling = sibling.or(Some(frame.atom));
                        } else if stack.last().is_some_and(|f| f.indent < indent) {
                            return fail(no, "Siblings must share their indentation");
                        }
                    }
                    let parent = stack.last().map(|f| f.atom);
                    let new = self.atom(scope, no, &atom, specs)?;
                    if let Some(parent) = parent {
                        let r = pair(self.id(parent), "contains", self.id(new), false);
                        scope.relations.push(Value::Object(r));
                    }
                    if let Some(op) = op {
                        let Some(before) = sibling.or(parent) else {
                            return fail(no, format!("Nothing precedes {op} to relate to"));
                        };
                        let r = relation(no, &op, self.id(before), self.id(new), self.schema)?;
                        scope.relations.push(r);
                    }
                    stack.push(Frame { indent, atom: new });
                    attach = Some(new);
                    features = true;
                }
                Kind::Keyword(_) => unreachable!("keywords are handled above"),
            }
        }
        if stop.is_some() {
            bail!("invalid_pattern: Unterminated quantifier: close it with /-/");
        }
        Ok(stack)
    }

    fn atom(
        &mut self,
        scope: &mut Scope,
        no: usize,
        token: &str,
        specs: Vec<String>,
    ) -> Result<usize> {
        let (name, kind) = match token.split_once(':') {
            Some((name, kind)) => (Some(name), kind),
            None => (None, token),
        };
        if kind == "." || kind == ".." || kind.is_empty() {
            return fail(
                no,
                if kind == ".." {
                    ".. names the quantified atom in relations only"
                } else {
                    "Name the node type of every atom"
                },
            );
        }
        let reference = scope.names.get(kind).copied();
        if reference.is_some() && name.is_some() {
            return fail(
                no,
                format!("{kind} is already a name; write {kind} without a new name"),
            );
        }
        if reference.is_some() && self.schema.has_type(kind) {
            return fail(no, format!("{kind} is both a name and a node type"));
        }
        if let Some(name) = name {
            if !is_name(name) || is_generated(name) {
                return fail(no, format!("Unsupported atom name \"{name}\""));
            }
            if scope.names.contains_key(name) {
                return fail(no, format!("Duplicate name {name}"));
            }
        }
        let index = self.atoms.len();
        let id = name.map_or_else(|| format!("_{}", index + 1), str::to_owned);
        let kind = match reference {
            Some(r) => self.atoms[r].kind.clone(),
            None => kind.to_owned(),
        };
        self.atoms.push(Atom {
            id: id.clone(),
            kind,
            name: name.map(str::to_owned),
            no,
            specs,
            quantifiers: Vec::new(),
        });
        if let Some(name) = name {
            scope.names.insert(name.to_owned(), index);
        }
        scope.atoms.push(index);
        // A reference atom `b f=v` is a new atom that is the same node as b.
        if let Some(r) = reference {
            let r = pair(self.id(r), "same_node", &id, false);
            scope.relations.push(Value::Object(r));
        }
        Ok(index)
    }

    fn names(&self, parent: usize) -> HashMap<String, usize> {
        let mut visible = HashMap::from([("..".to_owned(), parent)]);
        if let Some(name) = &self.atoms[parent].name {
            visible.insert(name.clone(), parent);
        }
        visible
    }

    /// A /have/ part (`have`) may only add relations between the /where/ atoms (and `..`).
    fn part(
        &mut self,
        visible: HashMap<String, usize>,
        stack: Vec<Frame>,
        (indent, depth): (usize, usize),
        open: (usize, &str),
        have: bool,
    ) -> Result<(Scope, Vec<Frame>)> {
        let mut inner = Scope::new(visible);
        let after = self.body(&mut inner, stack, Some(indent), depth)?;
        // Context-Fabric ignores an empty quantifier template, which TF's formulas do not; refuse it.
        if inner.atoms.is_empty() && !(have && !inner.pending.is_empty()) {
            return fail(
                open.0,
                if have {
                    "Every /have/ template needs an atom or a relation".to_owned()
                } else {
                    format!("Every {} template needs an atom", open.1)
                },
            );
        }
        Ok((inner, after))
    }

    fn close(&mut self) -> String {
        let word = match &self.lines[self.at].kind {
            Kind::Keyword(word) => word.clone(),
            _ => unreachable!("a template body ends at a keyword"),
        };
        self.at += 1;
        word
    }

    fn quantifier(&mut self, parent: usize, indent: usize, depth: usize) -> Result<()> {
        let no = self.lines[self.at].no;
        let word = self.close();
        let open = (no, word.as_str());
        let base = vec![Frame {
            indent,
            atom: parent,
        }];
        let q = match open.1 {
            "/without/" => {
                let (inner, _) =
                    self.part(self.names(parent), base, (indent, depth), open, false)?;
                if self.close() != "/-/" {
                    return fail(no, "/without/ ends with /-/");
                }
                json!({ "kind": "without", "pattern": self.finish(inner)? })
            }
            "/where/" => {
                let (inner, after) =
                    self.part(self.names(parent), base, (indent, depth), open, false)?;
                if self.close() != "/have/" {
                    return fail(no, "/where/ needs /have/ before /-/");
                }
                // /have/ continues the /where/ template: its atoms nest under /where/ atoms and see their names.
                let mut visible = self.names(parent);
                for (k, &v) in &inner.names {
                    if k != ".." {
                        visible.insert(k.clone(), v);
                    }
                }
                let pattern = self.finish(inner)?;
                let (have, _) = self.part(visible, after, (indent, depth), open, true)?;
                if self.close() != "/-/" {
                    return fail(no, "/have/ ends with /-/");
                }
                json!({ "kind": "where", "pattern": pattern, "have": self.finish(have)? })
            }
            _ => {
                let mut alternatives = Vec::new();
                loop {
                    let (inner, _) = self.part(
                        self.names(parent),
                        base.clone(),
                        (indent, depth),
                        open,
                        false,
                    )?;
                    alternatives.push(self.finish(inner)?);
                    match self.close().as_str() {
                        "/-/" => break,
                        "/or/" => {}
                        _ => {
                            return fail(
                                no,
                                "/with/ alternatives are separated by /or/ and end with /-/",
                            );
                        }
                    }
                }
                json!({ "kind": "with", "alternatives": alternatives })
            }
        };
        self.atoms[parent].quantifiers.push(q);
        Ok(())
    }

    /// Nodes are built last, once feature lines and quantifiers are known, with keys in one order.
    fn finish(&mut self, scope: Scope) -> Result<Value> {
        let mut nodes = Vec::new();
        for &index in &scope.atoms {
            let atom = &self.atoms[index];
            let mut parts = Vec::new();
            for spec in &atom.specs {
                parts.extend(condition(atom.no, spec, &atom.kind, self.schema)?);
            }
            let mut node = Map::new();
            node.insert("id".into(), json!(atom.id));
            node.insert("type".into(), json!(atom.kind));
            if let Some(filter) = combine(parts) {
                node.insert("where".into(), filter);
            }
            if !atom.quantifiers.is_empty() {
                node.insert("quantifiers".into(), json!(atom.quantifiers));
            }
            nodes.push(Value::Object(node));
        }
        let mut relations = scope.relations;
        for r in &scope.pending {
            let resolve = |name: &str| match scope.names.get(name) {
                Some(&atom) => Ok(atom),
                None => fail(r.no, format!("Relation with undefined name {name}")),
            };
            let (from, to) = (resolve(&r.from)?, resolve(&r.to)?);
            relations.push(relation(
                r.no,
                &r.op,
                self.id(from),
                self.id(to),
                self.schema,
            )?);
        }
        Ok(json!({ "nodes": nodes, "relations": relations }))
    }
}

/// Parse a Text-Fabric search template into a JSON pattern. Atoms keep their names as IDs; unnamed
/// atoms are `_1`, `_2`, … by their position in the template. Variable order is atom order.
pub fn parse(template: &str, schema: &dyn Schema) -> Result<Value> {
    if template.encode_utf16().count() > CHARS {
        bail!("invalid_pattern: Templates are at most {CHARS} characters");
    }
    let mut lines = Vec::new();
    for (i, raw) in template.split('\n').enumerate() {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(line) = classify(raw, i + 1)? {
            lines.push(line);
        }
    }
    Parser {
        lines,
        schema,
        atoms: Vec::new(),
        at: 0,
    }
    .parse()
}
