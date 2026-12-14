//! TS ↔ Rust differential conformance suite: executes the exact shared corpus in
//! `test/differential-effects-corpus.json` and verifies identical normalized JSON outcomes.

#![cfg(feature = "compiler")]

mod support;

use forkscript::Runtime;
use serde_json::Value as Json;

fn corpus() -> Vec<(String, String, Json)> {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../test/differential-effects-corpus.json");
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    let raw: Json =
        serde_json::from_slice(&bytes).expect("differential-effects-corpus.json must parse");
    raw.as_array()
        .expect("corpus must be a JSON array")
        .iter()
        .map(|entry| {
            (
                entry["name"].as_str().expect("name").to_owned(),
                entry["code"].as_str().expect("code").to_owned(),
                entry.get("expected").expect("expected").clone(),
            )
        })
        .collect()
}

#[test]
fn differential_effects_corpus_matches_typescript_oracle() {
    let rt = Runtime::make();
    let cases = corpus();
    assert!(cases.len() >= 49, "expected at least 49 differential cases");
    let names: std::collections::HashSet<_> = cases.iter().map(|(name, ..)| name).collect();
    assert_eq!(names.len(), cases.len(), "duplicate differential case");
    for (name, code, expected) in &cases {
        support::check(&rt, name, code, Ok(expected.clone()), &[]);
        eprintln!("passed {name} (blocking and future)");
    }
}

#[test]
fn differential_effects_corpus_matches_in_round_trip_mode() {
    support::in_round_trip_mode("differential_effects_corpus_matches_typescript_oracle");
}
