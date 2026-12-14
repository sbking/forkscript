//! Cross-checks for the compact VM and ForkScript's branch boundaries.
#![cfg(feature = "compiler")]

mod support;

use forkscript::{HostFunction, HostValue, Runtime};
use serde_json::json;

#[test]
fn byte_lend_captures_storage_before_it_leaves_the_vm() {
    let rt = Runtime::make().globals(|_| {
        [(
            "fillBorrowed",
            HostFunction::new(|args, _| {
                let HostValue::TypedArray(t) = &args[0] else {
                    panic!("expected a borrowed view")
                };
                t.with_bytes_mut(|data| data.fill(0x55));
                HostValue::Undefined
            }),
        )]
    });
    support::check(
        &rt,
        "byte lend",
        r#"
        const pause = Fx.op("lend")
        let borrowed
        return Fx.handle(() => {
            const words = new Uint16Array([257, 514, 771])
            borrowed = words.subarray(1)
            const result = Fx.perform(pause, 0)
            return [result, words[0], words[1], words[2]]
        }, {
            [pause](_, k) {
                fillBorrowed(borrowed)
                const live = [borrowed[0], borrowed[1]]
                return [live, k(7), k(8)]
            }
        })
    "#,
        Ok(json!([
            [21845, 21845],
            [7, 257, 514, 771],
            [8, 257, 514, 771]
        ])),
        &[],
    );
}

#[test]
fn single_resume_and_isolated_copy_agree_on_control_and_cleanup() {
    let rt = Runtime::make();
    let code = r#"
        const pause = Fx.op("resume")
        const trace = []
        const run = (mode) => Fx.handle(() => {
            const box = { field: 4 }
            const view = new Uint8Array([3, 6, 9])
            const map = new Map([[box, view]])
            const guard = Fx.guard({name:"fixture", onAbort(x) { trace.push("abort:" + x) }})
            try {
                const n = Fx.perform(pause, mode)
                map.get(box)[1] += n
                trace.push("value:" + view[1])
                return [box.field, view[1], map.get(box).buffer === view.buffer]
            } catch(e) {
                trace.push("caught:" + e)
                return "caught"
            } finally {
                trace.push("finally:" + mode)
                if (mode !== "abort") guard.release()
            }
        }, {
            [pause](mode, k) {
                if (mode === "abort") { k.abort("stop"); k.abort("again"); return k.aborted }
                if (mode === "throw") return k.throw("sent")
                return k(5)
            }
        }, { oneShot: ONE_SHOT })
        return [run("resume"), run("throw"), run("abort"), trace]
    "#;
    for one_shot in ["true", "false"] {
        support::check(
            &rt,
            one_shot,
            &code.replace("ONE_SHOT", one_shot),
            Ok(json!([
                [4, 11, true],
                "caught",
                true,
                [
                    "value:11",
                    "finally:resume",
                    "caught:sent",
                    "finally:throw",
                    "finally:abort",
                    "abort:stop"
                ]
            ])),
            &[],
        );
    }
}

#[test]
fn settled_and_thenable_callbacks_do_not_escape_delimited_run() {
    support::check(
        &Runtime::make(),
        "reaction ownership",
        r#"
        const log = []
        const result = Fx.runDelimited(async () => {
            const first = await Promise.resolve(4).then(v => { log.push("then"); return v })
            const second = await Promise.resolve({
                then(resolve) { log.push("method"); resolve(first + 1) }
            })
            return await Promise.resolve({
                get then() {
                    log.push("getter")
                    return resolve => { log.push("body"); resolve(second + 1) }
                }
            })
        })
        log.push("after")
        return [result, log]
    "#,
        Ok(json!([6, ["then", "method", "getter", "body", "after"]])),
        &[],
    );
}

#[test]
fn web_and_regexp_working_state_is_private_to_each_shot() {
    for isolate in ["true", "false"] {
        let code = r#"
            const pause = Fx.op("pick")
            const run = body => Fx.handle(body, {
                [pause](_,k) { return [k("A"), k("B")] }
            }, {isolate: ISOLATE})
            function *pairs() {
              yield ["first", "1"]
              yield ["second", Fx.perform(pause, 0)]
              yield ["third", "3"]
            }
            return [
                run(() => new URLSearchParams(pairs()).toString()),
                // Allocate the caller's spread result *after* the effect. In shared
                // mode an array created before the constructor is shared by design.
                run(() => { const headers = new Headers(pairs()); return [...headers] }),
                run(() => "abac".replace(/a/g, (match, i) => i === 0 ? "start" : Fx.perform(pause, 0)))
            ]
        "#;
        support::check(
            &Runtime::make(),
            isolate,
            &code.replace("ISOLATE", isolate),
            Ok(json!([
                ["first=1&second=A&third=3", "first=1&second=B&third=3"],
                [
                    [["first", "1"], ["second", "A"], ["third", "3"]],
                    [["first", "1"], ["second", "B"], ["third", "3"]]
                ],
                ["startbAc", "startbBc"]
            ])),
            &[],
        );
    }
}

#[test]
fn waiting_for_a_host_argument_keeps_the_async_handler() {
    use forkscript::{Translate, TranslatePromises};
    let rt = Runtime::make()
        .translate(Translate {
            promises: TranslatePromises::Await,
            ..Translate::default()
        })
        .globals(|_| {
            [(
                "echo",
                HostFunction::new(|args, _| args.into_iter().next().unwrap_or_default()),
            )]
        });
    support::check(
        &rt,
        "host argument wake",
        r#"
        const pick = Fx.op("after host argument")
        return await Fx.handle(async () => {
            const value = echo(Promise.resolve(20).then(v => v))
            return Fx.perform(pick, value) + 1
        }, {
            [pick](v, k) {return k.resume(v * 2)}
        })
    "#,
        Ok(json!(41)),
        &[],
    );
}

#[test]
fn from_async_owns_its_result_and_cursor_across_a_suspended_mapper() {
    for isolate in ["true", "false"] {
        let code = r#"
            const p = Fx.op("map")
            const run = input => Fx.handle(
                () => Array.fromAsync(input, v => v === 2 ? Fx.perform(p, 0) : v),
                {
                    [p]: async (_, k) => {
                        const a = await k.resume(7)
                        const b = await k.resume(8)
                        return [a, b]
                    }
                },
                {isolate: ISOLATE}
            )
            return [await run([1,2,3]), await run({length:3,0:1,1:2,2:3})]
        "#;
        support::check(
            &Runtime::make(),
            isolate,
            &code.replace("ISOLATE", isolate),
            Ok(json!([[[1, 7, 3], [1, 8, 3]], [[1, 7, 3], [1, 8, 3]]])),
            &[],
        );
    }
}

#[test]
fn all_binary_views_keep_one_store_per_world() {
    for isolate in [true, false] {
        let code = r#"
            const choice = Fx.op("write")
            const types = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array,
                Uint16Array, Int32Array, Uint32Array, Float16Array, Float32Array,
                Float64Array, BigInt64Array, BigUint64Array, Buffer]
            const run = T => {
                const outer = new Uint8Array([11])
                const result = Fx.handle(() => {
                    const values = T === Buffer ? Buffer.alloc(4) : new T(4)
                    const view = values.subarray(1, 3)
                    const bytes = new Uint8Array(values.buffer)
                    const data = new DataView(view.buffer, view.byteOffset, view.byteLength)
                    const i = view.byteOffset
                    data.setUint8(0, 17)
                    const n = Fx.perform(choice, 0)
                    const before = bytes[i]
                    data.setUint8(0, n)
                    outer[0] += n
                    return [before, bytes[i], bytes[0], outer[0], data.buffer === values.buffer,
                        view.buffer === bytes.buffer, view.byteOffset === bytes.length / 4,
                        data.byteLength === bytes.length / 2]
                }, {[choice](_, k) { return [k.resume(5), k.resume(9)] }}, {isolate:ISOLATE})
                return [result, outer[0]]
            }
            return types.map(run)
        "#;
        let second = if isolate { 17 } else { 5 };
        let expected = json!([
            [
                [17, 5, 0, 16, true, true, true, true],
                [second, 9, 0, 25, true, true, true, true]
            ],
            25
        ]);
        support::check(
            &Runtime::make(),
            "binary views",
            &code.replace("ISOLATE", &isolate.to_string()),
            Ok(json!(vec![expected; 13])),
            &[],
        );
    }
}

#[test]
fn collection_positions_signed_zero_nan_and_weak_aliases_survive_shots() {
    let code = r#"
        const choice = Fx.op("table")
        return Fx.handle(() => {
            const key = {}, stale = {}
            const map = new Map([[stale,"x"],[-0,"zero"],[NaN,"nan"],[key,"object"]])
            const set = new Set([stale,-0,NaN,key])
            const weakMap = new WeakMap([[key,map]])
            const weakSet = new WeakSet([key, stale])
            const m = map.keys(), s = set.values()
            m.next(); s.next()
            map.delete(stale); set.delete(stale); weakSet.delete(stale)
            map.set(stale,"tail"); set.add(stale)
            const n = Fx.perform(choice, 0)
            map.set(NaN,n); map.set(0,n + 1); set.add(NaN); set.add(+0)
            const out = [map.size, set.size, map.get(NaN), map.get(-0),
                Object.is(m.next().value,+0), Object.is(s.next().value,+0),
                Number.isNaN(m.next().value), Number.isNaN(s.next().value),
                m.next().value === key, s.next().value === key,
                m.next().value === stale, s.next().value === stale,
                m.next().done, s.next().done,
                weakMap.get(key) === map, weakSet.has(key), !weakSet.has(stale)]
            weakSet.delete(key); weakMap.delete(key)
            return out
        }, {[choice](_, k) {return [k.resume(1),k.resume(2)]}})
    "#;
    let expected: Vec<_> = (1..=2)
        .map(|n| {
            let mut results = vec![json!(4), json!(4), json!(n), json!(n + 1)];
            results.extend(vec![json!(true); 13]);
            results
        })
        .collect();
    support::check(
        &Runtime::make(),
        "collection positions",
        code,
        Ok(json!(expected)),
        &[],
    );
}

/// Eager value copies model the two handler captures. The outer binding is
/// shared by inner siblings, a deliberately leaked view changes between shots,
/// and the explicit shared cell advances through all four leaves.
#[test]
fn nested_shots_match_an_eager_model_for_100_seeds() {
    const CODE: &str = r#"
        const outer = Fx.op("outer"), inner = Fx.op("inner")
        const log = []
        const inputs = INPUTS, xs = XS, ys = YS
        Fx.handle(() => {
            const shared = Fx.shared(0)
            let a = 17
            const advance = n => a = (a + n) & 255
            const x = Fx.perform(outer, 0)
            let touch
            Fx.handle(() => {
                const storage = new Uint8Array([21, 34, 55, 89])
                const sub = storage.subarray(1)
                const view = new DataView(storage.buffer, 1, 3)
                const obj = {count: 13}
                touch = n => { storage[1] = n; obj.count += 1 }
                const y = Fx.perform(inner, 0)
                for (let i = 0; i < inputs.length; ++i) {
                    const d = (inputs[i] + x + y) & 255
                    const slot = d % 3
                    const before = sub[slot]
                    view.setUint8(slot, before + d)
                    obj.count += d
                    shared.value++
                    log.push([x, y, advance(d), before, storage[slot + 1], obj.count, shared.value])
                }
            }, {
                [inner](_, k) {
                    for (const y of ys) { touch(y); k.resume(y) }
                }
            }, {isolate: INNER})
        }, {
            [outer](_, k) { for (const x of xs) k.resume(x) }
        }, {isolate: OUTER})
        return log
    "#;
    let rt = Runtime::make();
    for seed in 0u32..100 {
        // The script consumes the generated operands. It never runs the
        // generator, so a divergence can be replayed from the seed alone.
        let mut state = seed ^ 0x15a3_9e71;
        let inputs: [u8; 16] = std::array::from_fn(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 24) as u8
        });
        let outer = seed & 1 != 0;
        let inner = seed & 2 != 0;
        let xs = if seed & 4 == 0 { [11u8, 23] } else { [23, 11] };
        let ys = if seed & 8 == 0 { [41u8, 97] } else { [97, 41] };
        let code = CODE
            .replace("INPUTS", &json!(inputs).to_string())
            .replace("XS", &json!(xs).to_string())
            .replace("YS", &json!(ys).to_string())
            .replace("OUTER", &outer.to_string())
            .replace("INNER", &inner.to_string());
        let mut expected = Vec::new();
        let mut enclosing = 17u8;
        for x in xs {
            let mut a = enclosing;
            let captured = ([34u8, 55, 89], 13u32);
            let mut live = captured;
            for y in ys {
                live.0[0] = y;
                live.1 += 1;
                let (mut data, mut count) = if inner { captured } else { live };
                for n in inputs {
                    let d = n.wrapping_add(x).wrapping_add(y);
                    let index = (d % 3) as usize;
                    let before = data[index];
                    data[index] = before.wrapping_add(d);
                    a = a.wrapping_add(d);
                    count += u32::from(d);
                    expected.push(json!([
                        x,
                        y,
                        a,
                        before,
                        data[index],
                        count,
                        expected.len() + 1
                    ]));
                }
                if !inner {
                    live = (data, count);
                }
            }
            if !outer {
                enclosing = a;
            }
        }
        assert_eq!(expected.len(), 64);
        support::check(
            &rt,
            &format!("seed {seed}"),
            &code,
            Ok(json!(expected)),
            &[],
        );
    }
}

#[test]
fn compact_effects_round_trip() {
    support::in_round_trip_mode("single_resume_and_isolated_copy_agree_on_control_and_cleanup");
    support::in_round_trip_mode("settled_and_thenable_callbacks_do_not_escape_delimited_run");
    support::in_round_trip_mode("web_and_regexp_working_state_is_private_to_each_shot");
    support::in_round_trip_mode("waiting_for_a_host_argument_keeps_the_async_handler");
    support::in_round_trip_mode("from_async_owns_its_result_and_cursor_across_a_suspended_mapper");
    support::in_round_trip_mode("all_binary_views_keep_one_store_per_world");
    support::in_round_trip_mode(
        "collection_positions_signed_zero_nan_and_weak_aliases_survive_shots",
    );
    support::in_round_trip_mode("nested_shots_match_an_eager_model_for_100_seeds");
}
