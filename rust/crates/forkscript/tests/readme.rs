//! The Rust host example in the root README, run as written: one runtime pauses at a host effect and seals the
//! continuation, and another with the same key resumes it.

use forkscript::{HostEffect, HostValue, Runtime};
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
            "WaitForApproval",
            HostEffect::new(move |_order, k, _| {
                *slot.lock().unwrap() = Some(k.to_bytes()); // seal the paused call stack
                Ok(HostValue::from("waiting"))
            }),
        )]
    });
    let paused = worker_a
        .execute(r#"return Effect.perform("WaitForApproval", 250) ? "charged 250" : "cancelled""#);
    assert_eq!(paused.json().unwrap(), json!("waiting"));

    let worker_b = Runtime::make().continuation_key(key);
    let bytes = saved.lock().unwrap().take().unwrap();
    assert_eq!(&bytes[..8], b"FRKSEAL1");
    let resumed = worker_b.resume_continuation(&bytes, true).unwrap(); // "charged 250"
    assert_eq!(resumed.json().unwrap(), json!("charged 250"));
}
