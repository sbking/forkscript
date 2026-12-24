//! Cross-runtime continuation contracts, including limits already spent by the donor.
#![cfg(all(feature = "compiler", unix))]

use std::sync::{Arc, Mutex};

use forkscript::{
    Data, DiagnosticKind, HostEffect, HostFunction, HostValue, Limits, ProgramOptions, Runtime,
};
use serde_json::json;

const KEY: &[u8] = b"continuation-boundary-tests";

fn capture(code: &str, limits: Limits) -> (Vec<u8>, u64) {
    let saved = Arc::new(Mutex::new(None));
    let export = saved.clone();
    let rt = Runtime::make()
        .limits(limits)
        .continuation_key(KEY)
        .fx(move |_| {
            let export = export.clone();
            [(
                "Gate",
                HostEffect::new(move |_, k, _| {
                    let steps = k.snapshot().0["header"]["budget"]["stepsUsed"]
                        .as_u64()
                        .unwrap_or(0);
                    *export.lock().unwrap() = Some((k.try_to_bytes().unwrap(), steps));
                    Ok(HostValue::from("saved"))
                }),
            )]
        });
    assert_eq!(rt.execute(code).json().unwrap(), json!("saved"));
    saved.lock().unwrap().take().unwrap()
}

#[test]
fn host_resume_spends_the_original_steps_exactly_once() {
    let code = r#"
        let a = 0
        for (let i = 0; i < 137; i++) a += i
        const v = Fx.perform("Gate")
        for (let j = 0; j < 211; j++) a += j
        return a + v
    "#;
    let limits = |n| Limits {
        max_steps: Some(n),
        ..Limits::default()
    };
    let (bytes, spent) = capture(code, limits(800));
    assert_eq!(spent, 138);
    let resume = |bytes: &[u8], cap| {
        Runtime::make()
            .continuation_key(KEY)
            .limits(limits(cap))
            .resume_continuation(bytes, 3.0)
            .unwrap()
    };
    // The resumed native call costs 50 and the second loop has 211 back-edges.
    let total = spent + 50 + 211;
    for n in [total - 1, total, total + 1] {
        let out = resume(&bytes, n);
        if n < total {
            assert_eq!(out.result.unwrap_err().kind, DiagnosticKind::StepExceeded);
        } else {
            assert_eq!(out.json().unwrap(), json!(31474), "cap {n}, spent {spent}");
        }
    }
    let (tight, _) = capture(code, limits(total - 1));
    assert_eq!(
        resume(&tight, 800).result.unwrap_err().kind,
        DiagnosticKind::StepExceeded
    );
}

#[test]
fn host_resume_checks_already_allocated_values_against_the_recipient() {
    let (bytes, _) = capture(
        r#"
        const live = [1, 2, 3, 4, 5, 6, 7]
        Fx.perform("Gate")
        return live[6]
    "#,
        Limits::default(),
    );
    for n in [6, 7, 8] {
        let out = Runtime::make()
            .continuation_key(KEY)
            .limits(Limits {
                max_array_length: Some(n),
                ..Limits::default()
            })
            .resume_continuation(&bytes, 0.0);
        if n < 7 {
            assert!(
                out.is_err_and(|e| e.message.contains("array length")),
                "accepted a saved array of length 7 under cap {n}"
            );
        } else {
            assert_eq!(out.unwrap().json().unwrap(), json!(7));
        }
    }
    for (limit, why) in [
        (
            Limits {
                max_objects: Some(8),
                ..Limits::default()
            },
            "object limit",
        ),
        (
            Limits {
                max_strings: Some(8),
                ..Limits::default()
            },
            "string limit",
        ),
        (
            Limits {
                max_heap_bytes: Some(8),
                ..Limits::default()
            },
            "heap limit",
        ),
    ] {
        let out = Runtime::make()
            .continuation_key(KEY)
            .limits(limit)
            .resume_continuation(&bytes, 0.0);
        match out {
            Err(e) => assert!(e.message.contains(why), "{why}: {e}"),
            Ok(o) => panic!("accepted a saved state past the {why}: {o:?}"),
        }
    }
}

#[test]
fn portable_guest_import_installs_the_donors_prelude_without_running_accessors() {
    let code = r#"
        const op = Fx.op("gate")
        if (mode === "save") {
            await Array.fromAsync([1])
            return Fx.handle(() => {
                const x = Fx.perform(op)
                return Array.fromAsync([x, 9])
            }, { [op](_, k) { return Array.from(k.toBytes()) } })
        }
        if (mode === "trap") {
            let hit = 0
            Object.defineProperty(Array, "fromAsync", { get() { hit++; return null } })
            try { Continuation.fromBytes(new Uint8Array(saved)) }
            catch (e) { return [hit, e.message] }
            return "unexpected success"
        }
        const k = Continuation.fromBytes(new Uint8Array(saved))
        return [await k.resume(41), await k.resume(42), await Array.fromAsync([7])]
    "#;
    let run = |mode: &str, saved| {
        Runtime::make().continuation_key(KEY).execute_with(
            code,
            &ProgramOptions::new().bindings([("mode", Data::from(mode)), ("saved", saved)]),
        )
    };
    let bytes = run("save", Data::Null).json().unwrap();
    let trap = run("trap", Data::from_json(&bytes)).json().unwrap();
    assert_eq!(trap[0], 0, "{trap}");
    assert!(
        trap[1]
            .as_str()
            .is_some_and(|s| s.contains("Array.fromAsync")),
        "{trap}"
    );
    assert_eq!(
        run("load", Data::from_json(&bytes)).json().unwrap(),
        json!([[41, 9], [42, 9], [7]])
    );
}

fn refuses_opaque_value(rt: Runtime, value: &str, why: &str) {
    let code = format!(
        r#"
        const op = Fx.op("gate")
        return Fx.handle(() => {{
            const hold = {{ v: {value} }}
            Fx.perform(op)
            return hold.v
        }}, {{ [op](_, k) {{
            try {{ k.toBytes(); return "unexpected success" }}
            catch (e) {{ return e.message }}
        }} }})
    "#
    );
    let out = rt.continuation_key(KEY).execute(&code).json().unwrap();
    assert!(
        out.as_str().is_some_and(|s| s.contains(why)),
        "{value}: {out}"
    );
}

#[test]
fn portable_guest_capture_refuses_tokens_and_host_item_callbacks() {
    let rt = Runtime::make().globals(|_| {
        [
            ("token", HostFunction::new(|_, _| HostValue::token(42))),
            (
                "items",
                HostFunction::direct(|ctx, args| {
                    ctx.host_items(args.get(0), args.get(1), args.get(2))
                }),
            ),
        ]
    });
    refuses_opaque_value(rt.clone(), "token()", "opaque host token");
    refuses_opaque_value(
        rt,
        "items(null, () => 1, () => true)",
        "host item callbacks",
    );
}

#[cfg(feature = "labels")]
#[test]
fn portable_guest_capture_refuses_label_wrappers() {
    use forkscript::{Decision, Labels, Verdict};
    let rt = Runtime::make()
        .labels(|_: &Decision<'_>| Ok(Verdict::Allow))
        .globals(|_| {
            [(
                "tag",
                HostFunction::new(|_, _| HostValue::from("x").labeled(Labels::new(["private"]))),
            )]
        });
    refuses_opaque_value(rt, "tag()", "label state");
}

#[test]
fn saved_state_and_guest_import_bind_aliases_scope_and_boot_code() {
    fn setup(alias: &str, scope: &str, value: u32) -> Runtime {
        let boot = Runtime::make()
            .compile_module(&format!("return {{ answer: {value} }}"), "base.js")
            .unwrap();
        Runtime::make()
            .continuation_key(KEY)
            .boot_modules([boot])
            .modules([(alias, "answer")])
            .scope_id(scope)
    }
    let rt = setup("value", "alpha", 40);
    let (session, start) = rt.session("return { next: () => answer + 2 }", &ProgramOptions::new());
    start.result.unwrap();
    let saved = session.save().unwrap();
    assert_eq!(saved.0["format"], 38);
    for old in [4, 7, 9, 30] {
        let mut changed = saved.clone();
        changed.0["format"] = json!(old);
        assert!(
            rt.restore_session(&changed)
                .err()
                .unwrap()
                .message
                .contains("format")
        );
    }
    let code = r#"
        if (data === null) {
            const op = Fx.named("capture")
            return Fx.handle(() => answer + Fx.perform(op),
                { [op](_, k) { return Array.from(k.toBytes()) } })
        }
        return Continuation.fromBytes(new Uint8Array(data)).resume(2)
    "#;
    let bytes = rt
        .execute_with(
            code,
            &ProgramOptions::new().bindings([("data", Data::Null)]),
        )
        .json()
        .unwrap();
    let input = ProgramOptions::new().bindings([("data", Data::from_json(&bytes))]);
    let same = setup("value", "alpha", 40);
    assert_eq!(
        same.restore_session(&saved)
            .unwrap()
            .call("next", &[])
            .json()
            .unwrap(),
        json!(42)
    );
    assert_eq!(same.execute_with(code, &input).json().unwrap(), json!(42));
    for other in [
        setup("alias", "alpha", 40),
        setup("value", "bravo", 40),
        setup("value", "alpha", 41),
    ] {
        let err = other
            .restore_session(&saved)
            .err()
            .expect("incompatible host");
        assert!(err.message.contains("other host globals"), "{err}");
        let diagnostic = other.execute_with(code, &input).result.unwrap_err();
        assert!(
            diagnostic.message_lossy().contains("different program"),
            "{diagnostic:?}"
        );
    }
}

#[test]
fn sparse_array_and_buffer_caps_apply_to_saved_branches() {
    let (sparse, _) = capture(
        r#"const a = []; a[20000] = 7; Fx.perform("Gate"); return a.length"#,
        Limits::default(),
    );
    let (buffer, _) = capture(
        r#"const a = new ArrayBuffer(64); const v = new DataView(a, 24, 40);
           Fx.perform("Gate"); return v.byteLength"#,
        Limits::default(),
    );
    for (bytes, cutoff, expected) in [(&sparse, 20001, 20001), (&buffer, 8, 40)] {
        for n in [cutoff - 1, cutoff, cutoff + 1] {
            let out = Runtime::make()
                .continuation_key(KEY)
                .limits(Limits {
                    max_array_length: Some(n),
                    ..Limits::default()
                })
                .resume_continuation(bytes, 0.0);
            if n < cutoff {
                assert!(out.is_err_and(|e| e.message.contains("length limit")));
            } else {
                assert_eq!(out.unwrap().json().unwrap(), json!(expected));
            }
        }
    }
}
