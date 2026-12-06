//! Page encodings as a tree, and their classification into the structural
//! layout and the compression schemes (view 6 of docs/design.md).
//!
//! lance describes a page encoding with protobuf types that change between file
//! format versions (pb21, pb23, ...). Instead of matching those types, this
//! module parses their `Debug` text into a generic tree: type names become
//! nodes, scalar fields become parameters, nested messages become children.
//! Wrappers that carry no meaning (`Some`, `PageLayout`, `CompressiveEncoding`)
//! are removed. The original text is always kept next to the tree, so an
//! unknown encoding still shows up, only less tidily.

use std::collections::BTreeMap;

use serde::Serialize;

/// One step of a page encoding, e.g. `MiniBlockLayout` or `InlineBitpacking`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EncodingNode {
    /// Type name as lance prints it.
    pub name: String,
    /// The field of the parent this node sits in, e.g. `value_compression`,
    /// `dictionary`, `rep_compression`. `None` for the root.
    pub role: Option<String>,
    pub params: BTreeMap<String, String>,
    pub children: Vec<EncodingNode>,
}

/// The two-stage classification described in docs/design.md ("ファイル形式").
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EncodingSummary {
    /// `mini-block`, `full-zip`, `constant`, `blob`, ... or the raw name.
    pub structure: String,
    /// Compression of the values, outermost first, without repeats, e.g.
    /// `["dictionary", "bitpacking", "lz4", "variable", "flat"]`.
    pub compression: Vec<String>,
    /// True if repetition or definition levels are stored (lists, nulls).
    pub has_repdef: bool,
}

/// Parses the `Debug` text of a page encoding and returns its tree.
/// Returns `None` if the text cannot be parsed.
pub fn parse(debug: &str) -> Option<EncodingNode> {
    let tokens = tokenize(debug)?;
    let mut parser = Parser { tokens, pos: 0 };
    let value = parser.value()?;
    let mut nodes = to_nodes(value, None);
    match nodes.len() {
        1 => nodes.pop(),
        _ => None,
    }
}

/// Classifies a parsed encoding tree.
pub fn summarize(root: &EncodingNode) -> EncodingSummary {
    let structure = match root.name.as_str() {
        "MiniBlockLayout" => "mini-block",
        "FullZipLayout" => "full-zip",
        "ConstantLayout" => "constant",
        "BlobLayout" => "blob",
        "AllNullLayout" => "all-null",
        other => other,
    }
    .to_string();
    let mut compression = Vec::new();
    let mut has_repdef = false;
    // The dictionary is applied first, so list it first.
    let (dict, rest): (Vec<_>, Vec<_>) = root
        .children
        .iter()
        .partition(|c| c.role.as_deref() == Some("dictionary"));
    if !dict.is_empty() {
        compression.push("dictionary".to_string());
    }
    for child in rest.iter().chain(dict.iter()) {
        if matches!(
            child.role.as_deref(),
            Some("rep_compression" | "def_compression")
        ) {
            has_repdef = true;
            continue;
        }
        collect_compression(child, &mut compression);
    }
    EncodingSummary {
        structure,
        compression,
        has_repdef,
    }
}

fn collect_compression(node: &EncodingNode, out: &mut Vec<String>) {
    let label = match node.name.as_str() {
        "InlineBitpacking" | "OutOfLineBitpacking" | "Bitpacking" => Some("bitpacking".to_string()),
        "Fsst" => Some("fsst".to_string()),
        "Rle" => Some("rle".to_string()),
        "Flat" => Some("flat".to_string()),
        "Variable" => Some("variable".to_string()),
        "ByteStreamSplit" => Some("byte-stream-split".to_string()),
        "Dictionary" => Some("dictionary".to_string()),
        "General" => node
            .children
            .iter()
            .find(|c| c.name == "BufferCompression")
            .and_then(|c| c.params.get("scheme"))
            .map(|s| s.trim_start_matches("CompressionAlgorithm").to_lowercase()),
        // Structural wrappers inside the compression: look through them.
        _ => None,
    };
    if let Some(label) = label {
        if !out.contains(&label) {
            out.push(label);
        }
    }
    for child in &node.children {
        collect_compression(child, out);
    }
}

// ------------------------------------------------------------------ Debug text -> tree

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Ident(String),
    Scalar(String),
    Bytes(usize),
    Punct(char),
}

fn tokenize(s: &str) -> Option<Vec<Token>> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == 'b' && chars.get(i + 1) == Some(&'"') {
            let (len, next) = string_literal(&chars, i + 1)?;
            out.push(Token::Bytes(len));
            i = next;
        } else if c == '"' {
            let start = i + 1;
            let (_, next) = string_literal(&chars, i)?;
            out.push(Token::Scalar(chars[start..next - 1].iter().collect()));
            i = next;
        } else if c.is_ascii_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            out.push(Token::Ident(chars[start..i].iter().collect()));
        } else if c.is_ascii_digit() || c == '-' {
            let start = i;
            i += 1;
            while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '.') {
                i += 1;
            }
            out.push(Token::Scalar(chars[start..i].iter().collect()));
        } else if "(){}[]:,".contains(c) {
            out.push(Token::Punct(c));
            i += 1;
        } else {
            return None;
        }
    }
    Some(out)
}

/// Reads a `"..."` literal starting at the quote. Returns the number of
/// characters inside (escapes counted once) and the index after the closing quote.
fn string_literal(chars: &[char], quote: usize) -> Option<(usize, usize)> {
    let mut i = quote + 1;
    let mut len = 0;
    while i < chars.len() {
        match chars[i] {
            '\\' => {
                i += if chars.get(i + 1) == Some(&'x') { 4 } else { 2 };
                len += 1;
            }
            '"' => return Some((len, i + 1)),
            _ => {
                i += 1;
                len += 1;
            }
        }
    }
    None
}

#[derive(Debug)]
enum Value {
    Struct(String, Vec<(String, Value)>),
    Tuple(String, Vec<Value>),
    Unit(String),
    Scalar(String),
    Bytes(usize),
    List(Vec<Value>),
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<Token> {
        let t = self.tokens.get(self.pos).cloned();
        self.pos += 1;
        t
    }

    fn eat(&mut self, c: char) -> bool {
        if self.peek() == Some(&Token::Punct(c)) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn value(&mut self) -> Option<Value> {
        match self.next()? {
            Token::Ident(name) => {
                if self.eat('(') {
                    let items = self.seq(')')?;
                    Some(Value::Tuple(name, items))
                } else if self.eat('{') {
                    let mut fields = Vec::new();
                    while !self.eat('}') {
                        let Token::Ident(field) = self.next()? else {
                            return None;
                        };
                        if !self.eat(':') {
                            return None;
                        }
                        fields.push((field, self.value()?));
                        self.eat(',');
                    }
                    Some(Value::Struct(name, fields))
                } else {
                    Some(Value::Unit(name))
                }
            }
            Token::Scalar(s) => Some(Value::Scalar(s)),
            Token::Bytes(n) => Some(Value::Bytes(n)),
            Token::Punct('[') => Some(Value::List(self.seq(']')?)),
            Token::Punct(_) => None,
        }
    }

    fn seq(&mut self, close: char) -> Option<Vec<Value>> {
        let mut items = Vec::new();
        while !self.eat(close) {
            items.push(self.value()?);
            self.eat(',');
        }
        Some(items)
    }
}

/// Names that only wrap the interesting value.
const TRANSPARENT: [&str; 6] = [
    "Some",
    "Structural",
    "PageLayout",
    "CompressiveEncoding",
    "Direct",
    "Legacy",
];

fn to_nodes(value: Value, role: Option<String>) -> Vec<EncodingNode> {
    match value {
        Value::Tuple(name, items) => {
            // `Some(x)`, `MiniBlockLayout(MiniBlockLayout { .. })`, ...
            let wraps_same = items.len() == 1
                && matches!(&items[0], Value::Struct(inner, _) | Value::Tuple(inner, _) if *inner == name);
            if TRANSPARENT.contains(&name.as_str()) || wraps_same {
                items
                    .into_iter()
                    .flat_map(|v| to_nodes(v, role.clone()))
                    .collect()
            } else {
                let mut node = EncodingNode {
                    name,
                    role,
                    params: BTreeMap::new(),
                    children: Vec::new(),
                };
                for (i, item) in items.into_iter().enumerate() {
                    add_field(&mut node, &i.to_string(), item);
                }
                vec![node]
            }
        }
        Value::Struct(name, fields) if TRANSPARENT.contains(&name.as_str()) => fields
            .into_iter()
            .flat_map(|(_, v)| to_nodes(v, role.clone()))
            .collect(),
        Value::Struct(name, fields) => {
            let mut node = EncodingNode {
                name,
                role,
                params: BTreeMap::new(),
                children: Vec::new(),
            };
            for (field, v) in fields {
                add_field(&mut node, &field, v);
            }
            vec![node]
        }
        Value::Unit(name) if name == "None" => Vec::new(),
        Value::Unit(name) => vec![EncodingNode {
            name,
            role,
            params: BTreeMap::new(),
            children: Vec::new(),
        }],
        Value::Scalar(_) | Value::Bytes(_) | Value::List(_) => Vec::new(),
    }
}

fn add_field(node: &mut EncodingNode, field: &str, value: Value) {
    match value {
        Value::Scalar(s) => {
            node.params.insert(field.to_string(), s);
        }
        Value::Bytes(n) => {
            node.params
                .insert(field.to_string(), format!("<{n} bytes>"));
        }
        Value::Unit(u) if u == "None" => {}
        // Enum-like values such as `CompressionAlgorithmZstd` read best as parameters.
        Value::Unit(u) => {
            node.params.insert(field.to_string(), u);
        }
        // `Some(x)` says nothing beyond `x`.
        Value::Tuple(name, mut items) if name == "Some" && items.len() == 1 => {
            add_field(node, field, items.remove(0));
        }
        // `BitsPerValue(4096)` reads best as one parameter.
        Value::Tuple(name, items) if items.len() == 1 && matches!(items[0], Value::Scalar(_)) => {
            if let Value::Scalar(s) = &items[0] {
                node.params
                    .insert(field.to_string(), format!("{name}({s})"));
            }
        }
        Value::List(items) => {
            let simple: Option<Vec<String>> = items
                .iter()
                .map(|v| match v {
                    Value::Scalar(s) | Value::Unit(s) => Some(s.clone()),
                    _ => None,
                })
                .collect();
            match simple {
                Some(list) => {
                    node.params.insert(field.to_string(), list.join(", "));
                }
                None => {
                    for item in items {
                        node.children
                            .extend(to_nodes(item, Some(field.to_string())));
                    }
                }
            }
        }
        other => node
            .children
            .extend(to_nodes(other, Some(field.to_string()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real Debug output of lance 15.0.0 page encodings (sample_db/demo.lance).
    const BITPACKED: &str = "Structural(PageLayout { layout: Some(MiniBlockLayout(MiniBlockLayout { rep_compression: None, def_compression: None, value_compression: Some(CompressiveEncoding { compression: Some(InlineBitpacking(InlineBitpacking { uncompressed_bits_per_value: 64, values: None })) }), dictionary: None, num_dictionary_items: 0, layers: [RepdefAllValidItem], num_buffers: 1, repetition_index_depth: 0, num_items: 40000, has_large_chunk: true })) })";
    const DICTIONARY: &str = "Structural(PageLayout { layout: Some(MiniBlockLayout(MiniBlockLayout { rep_compression: None, def_compression: None, value_compression: Some(CompressiveEncoding { compression: Some(InlineBitpacking(InlineBitpacking { uncompressed_bits_per_value: 32, values: None })) }), dictionary: Some(CompressiveEncoding { compression: Some(General(General { compression: Some(BufferCompression { scheme: CompressionAlgorithmLz4, level: None }), values: Some(CompressiveEncoding { compression: Some(Variable(Variable { offsets: Some(CompressiveEncoding { compression: Some(Flat(Flat { bits_per_value: 32, data: None })) }), values: None })) }) })) }), num_dictionary_items: 10, layers: [RepdefAllValidItem], num_buffers: 1, repetition_index_depth: 0, num_items: 40000, has_large_chunk: true })) })";
    const CONSTANT: &str = "Structural(PageLayout { layout: Some(ConstantLayout(ConstantLayout { layers: [RepdefAllValidItem], inline_value: Some(b\"\\x07\\0\\0\\0\"), rep_compression: None, def_compression: None, num_rep_values: 0, num_def_values: 0 })) })";
    const FULLZIP: &str = "Structural(PageLayout { layout: Some(FullZipLayout(FullZipLayout { bits_rep: 0, bits_def: 0, details: Some(BitsPerValue(4096)), num_items: 40000, num_visible_items: 40000, value_compression: Some(CompressiveEncoding { compression: Some(FixedSizeList(FixedSizeList { items_per_value: 128, has_validity: false, values: Some(CompressiveEncoding { compression: Some(Flat(Flat { bits_per_value: 32, data: None })) }) })) }), layers: [RepdefAllValidItem] })) })";
    const LIST: &str = "Structural(PageLayout { layout: Some(MiniBlockLayout(MiniBlockLayout { rep_compression: Some(CompressiveEncoding { compression: Some(OutOfLineBitpacking(OutOfLineBitpacking { uncompressed_bits_per_value: 16, values: Some(CompressiveEncoding { compression: Some(Flat(Flat { bits_per_value: 1, data: None })) }) })) }), def_compression: None, value_compression: Some(CompressiveEncoding { compression: Some(Fsst(Fsst { symbol_table: b\"\\xff\\0B\", binary: None })) }), dictionary: None, num_dictionary_items: 0, layers: [RepdefNullAndEmptyList, RepdefAllValidItem], num_buffers: 2, repetition_index_depth: 0, num_items: 24540, has_large_chunk: false })) })";

    #[test]
    fn bitpacked_integer() {
        let root = parse(BITPACKED).unwrap();
        assert_eq!(root.name, "MiniBlockLayout");
        assert_eq!(root.params["num_items"], "40000");
        assert_eq!(root.params["layers"], "RepdefAllValidItem");
        let child = &root.children[0];
        assert_eq!(child.name, "InlineBitpacking");
        assert_eq!(child.role.as_deref(), Some("value_compression"));
        assert_eq!(child.params["uncompressed_bits_per_value"], "64");
        let s = summarize(&root);
        assert_eq!(s.structure, "mini-block");
        assert_eq!(s.compression, ["bitpacking"]);
        assert!(!s.has_repdef);
    }

    #[test]
    fn dictionary_comes_first() {
        let s = summarize(&parse(DICTIONARY).unwrap());
        assert_eq!(
            s.compression,
            ["dictionary", "bitpacking", "lz4", "variable", "flat"]
        );
    }

    #[test]
    fn constant_keeps_inline_value_size() {
        let root = parse(CONSTANT).unwrap();
        assert_eq!(root.name, "ConstantLayout");
        assert_eq!(root.params["inline_value"], "<4 bytes>");
        assert_eq!(summarize(&root).structure, "constant");
        assert!(summarize(&root).compression.is_empty());
    }

    #[test]
    fn full_zip_vector() {
        let root = parse(FULLZIP).unwrap();
        assert_eq!(root.params["details"], "BitsPerValue(4096)");
        let s = summarize(&root);
        assert_eq!(s.structure, "full-zip");
        assert_eq!(s.compression, ["flat"]);
    }

    #[test]
    fn list_has_repdef() {
        let s = summarize(&parse(LIST).unwrap());
        assert_eq!(s.compression, ["fsst"]);
        assert!(s.has_repdef);
    }

    #[test]
    fn garbage_is_rejected() {
        assert!(parse("Foo { bar: ").is_none());
        assert!(parse("").is_none());
    }
}
