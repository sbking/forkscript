//! The Rust engine accepts plain JavaScript. Hosts erase any TypeScript before entry.
//! Reject foreign mode markers even on otherwise valid JS and rehashed state.

#![cfg(feature = "compiler")]

use forkscript::{CompileOptions, DiagnosticKind, ProgramOptions, Runtime};
use serde_json::json;

#[test]
fn source_entry_is_javascript_only() {
    let rt = Runtime::make();
    let source = "const x: number = 1; return x;";
    for error in [
        rt.compile(source).expect_err("program"),
        rt.compile_with(source, &CompileOptions::new().line_offset(1))
            .expect_err("offset"),
        rt.compile_module(source, "a.ts").expect_err("module"),
        rt.execute_with(source, &ProgramOptions::new())
            .result
            .expect_err("run"),
    ] {
        assert_eq!(error.kind, DiagnosticKind::ParseError);
        assert!(error.location.is_some());
    }
    let (mut session, init) = rt.session("return {};", &ProgramOptions::new());
    init.json().unwrap();
    assert!(session.eval_module(source, "a.ts").result.is_err());
    assert_eq!(
        session.eval_module("return 1;", "ok.js").json().unwrap(),
        json!(1)
    );
}

fn state_hash(state: &serde_json::Value) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in serde_json::to_vec(state).expect("the state serializes") {
        hash ^= byte as u64;
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

#[test]
fn snapshot_rejects_invalid_typescript_flags() {
    let rt = Runtime::make();
    let module = rt.compile_module("return {answer: 42}", "ok.js").unwrap();
    let (mut session, init) = rt.session("return {};", &ProgramOptions::new());
    init.json().unwrap();
    assert_eq!(
        session.eval_compiled(&module).json().unwrap(),
        json!({"answer":42})
    );
    let saved = session.save().unwrap();
    assert!(saved.0["header"]["source"].get("typescript").is_none());
    rt.restore_session(&saved).expect("unmodified JS");

    for bad in [json!(true), json!(1), json!("yes"), json!(null)] {
        let mut tampered = saved.clone();
        tampered.0["header"]["source"]["typescript"] = bad.clone();
        assert!(rt.restore_session(&tampered).is_err());
        for offset in [None, Some(1)] {
            let mut forged = saved.clone();
            let src = forged.0["state"]["modules"]["sources"][0]
                .as_array_mut()
                .unwrap();
            src.push(bad.clone());
            if let Some(offset) = offset {
                src.push(json!(offset));
            }
            forged.0["header"]["state"] = json!(state_hash(&forged.0["state"]));
            let err = rt.restore_session(&forged).err().expect("bad module mode");
            assert!(
                err.to_string().to_lowercase().contains("typescript"),
                "{err}"
            );
        }
    }
    let mut short = saved.clone();
    short.0["state"]["modules"]["sources"][0]
        .as_array_mut()
        .expect("a source is an array")
        .truncate(1);
    short.0["header"]["state"] = json!(state_hash(&short.0["state"]));
    assert!(
        rt.restore_session(&short).is_err(),
        "a module source without its code must be refused"
    );
}
