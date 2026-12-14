//! Line-oriented Rust adapter for the deterministic model in script/differential.
//! It does not share state or expected outcomes with the JS interpreter.
use std::io::{self, BufRead, Write};
use std::sync::{Arc, Mutex};

use forkscript::{HostFunction, HostValue, ProgramOptions, Runtime};
use serde::Deserialize;
use serde_json::{Value as Json, json};

#[derive(Deserialize)]
struct Input {
    id: String,
    source: String,
    input: Json,
}

fn main() -> io::Result<()> {
    let journal = Arc::new(Mutex::new(Vec::new()));
    let captures = journal.clone();
    let runtime = Runtime::make().globals(move |run| {
        let journal = captures.clone();
        let run = run.clone();
        let probe = HostFunction::new(move |args, call| {
            let n = args[0].as_f64().expect("numeric event") as i64;
            let key = call.key();
            let mut entries = journal.lock().unwrap();
            assert!(
                entries.iter().all(|entry: &Json| entry[0] != key),
                "duplicate delivery"
            );
            entries.push(json!([key, n]));
            run.set_metadata(json!([entries.len(), &key]));
            HostValue::Number((n + 1) as f64)
        });
        [("probe", probe)]
    });

    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let input: Input = serde_json::from_str(&line?)?;
        journal.lock().unwrap().clear();
        let options = ProgramOptions::new()
            .run_id(input.id)
            .bindings([("spec", input.input)]);
        let outcome = runtime.execute_with(input.source.as_str(), &options);
        let (value, error) = match outcome.json() {
            Ok(value) => (value, Json::Null),
            Err(d) => (
                Json::Null,
                json!([d.kind.name(), d.location, d.message_lossy()]),
            ),
        };
        let result = json!({
            "value": value,
            "error": error,
            "metadata": outcome.metadata.to_json(),
            "calls": *journal.lock().unwrap(),
            "logs": outcome.log_lines(),
            "warnings": outcome.warnings.iter().map(|w|w.kind.name()).collect::<Vec<_>>(),
            "truncated": outcome.truncated || outcome.value_truncated
        });
        serde_json::to_writer(&mut out, &result)?;
        writeln!(out)?;
    }
    out.flush()
}
