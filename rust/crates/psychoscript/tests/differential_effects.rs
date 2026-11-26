//! TS ↔ Rust differential conformance suite: executes the exact shared corpus in
//! `test/differential-effects-corpus.json` and verifies identical normalized JSON outcomes.

mod support;

use psychoscript::Runtime;
use serde_json::Value as Json;

fn corpus() -> Vec<(String, String, Json)> {
    let raw: Json = serde_json::from_str(include_str!(
        "../../../../test/differential-effects-corpus.json"
    ))
    .expect("differential-effects-corpus.json must parse");
    raw.as_array()
        .expect("corpus must be a JSON array")
        .iter()
        .map(|entry| {
            (
                entry["name"].as_str().expect("name").to_owned(),
                entry["code"].as_str().expect("code").to_owned(),
                entry["expected"].clone(),
            )
        })
        .collect()
}

#[test]
fn differential_effects_corpus_matches_typescript_oracle() {
    let rt = Runtime::make();
    let cases = corpus();
    assert!(cases.len() >= 26, "expected at least 26 differential cases");
    for (name, code, expected) in &cases {
        support::check(&rt, name, code, Ok(expected.clone()), &[]);
    }
}

#[test]
fn differential_effects_corpus_matches_in_round_trip_mode() {
    support::in_round_trip_mode("differential_effects_corpus_matches_typescript_oracle");
}
