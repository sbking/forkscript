//! The Rust host examples in the root README and `rust/README.md`, run as written: one runtime pauses at a declared
//! host effect and seals the continuation, and another with the same key resumes it; and a host effect resumes one
//! captured continuation once per choice, each branch with its own copy of the guest's state.

use forkscript::{HostEffect, HostValue, Limits, Runtime};
use serde_json::json;
use std::sync::{Arc, Mutex};

#[test]
fn readme_pause_and_resume_in_another_runtime() {
    let key = [7u8; 32]; // every worker shares this secret key
    let saved = Arc::new(Mutex::new(None::<Vec<u8>>));
    let slot = saved.clone();
    let worker_a = Runtime::make().continuation_key(key).effects(move |_| {
        let slot = slot.clone();
        [(
            "Approval.wait",
            HostEffect::new(move |_amount, k, _| {
                *slot.lock().unwrap() = Some(k.to_bytes()); // seal the paused call stack
                Ok(HostValue::from("waiting"))
            }),
        )]
    });
    let paused = worker_a.execute(
        r#"
    const Approval = defineEffect("Approval", { wait: (amount) => returns() });
    return Approval.wait(250) ? "charged 250" : "cancelled";
"#,
    );
    assert_eq!(paused.json().unwrap(), json!("waiting"));

    let worker_b = Runtime::make().continuation_key(key);
    let bytes = saved.lock().unwrap().take().unwrap();
    assert_eq!(&bytes[..8], b"FRKSEAL1");
    let resumed = worker_b.resume_continuation(&bytes, true).unwrap(); // "charged 250"
    assert_eq!(resumed.json().unwrap(), json!("charged 250"));
    let declined = worker_b.resume_continuation(&bytes, false).unwrap();
    assert_eq!(declined.json().unwrap(), json!("cancelled"));
}

#[test]
fn readme_host_effect_branches_isolated_state() {
    let runtime = Runtime::make()
        .continuation_key([0x42u8; 32])
        .effects(|_run| {
            [(
                "Branch.choose",
                HostEffect::new(|arg, k, _call| {
                    let choices = match arg {
                        HostValue::Array(items) => items,
                        _ => Vec::new(),
                    };
                    let mut outcomes = Vec::new();
                    for choice in choices.into_iter().flatten() {
                        let out = k.resume(choice);
                        let value = out
                            .result
                            .map(|v| v.to_host())
                            .unwrap_or(HostValue::Undefined);
                        outcomes.push(Some(value));
                    }
                    Ok(HostValue::Array(outcomes))
                }),
            )]
        })
        .limits(Limits {
            timeout_ms: Some(5_000),
            ..Default::default()
        });

    let outcome = runtime.execute(
        r#"
    const Branch = defineEffect("Branch", {
      choose: (options) => returns(),
    });
    const trace = ["init"];
    const pick = Branch.choose(["null-check", "rewrite"]);
    trace.push(pick);
    return { pick, trace };
"#,
    );
    assert_eq!(
        outcome.json().unwrap(),
        json!([
            { "pick": "null-check", "trace": ["init", "null-check"] },
            { "pick": "rewrite", "trace": ["init", "rewrite"] },
        ])
    );
}
