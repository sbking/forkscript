//! A checked-in PSBC image lets the minimal runtime exercise the same
//! continuation as the compiler-enabled build, including a captured cell.
use forkscript::{CompiledModule, LiveSession, ProgramOptions, Runtime};

#[cfg(feature = "compiler")]
const SOURCE: &str = r#"
    const choose = Fx.op("choose")
    return Fx.handle(() => {
        let local = 10
        const add = n => local += n
        const n = Fx.perform(choose, 0)
        return add(n)
    }, { [choose](_, k) { return [k.resume(7), k.resume(9)] } })
"#;

#[cfg(feature = "compiler")]
#[test]
fn recorded_module_matches_the_current_emitter() {
    let compiled = Runtime::make()
        .compile_module(SOURCE, "effect-cell.js")
        .expect("compile effect-cell.js");
    assert_eq!(compiled.to_bytes_stripped(), IMAGE);
    assert_eq!(compiled.to_bytes(), FULL);
}

const IMAGE: &[u8] = include_bytes!("fixtures/effect-cell.psbc");

const FULL: &[u8] = include_bytes!("fixtures/effect-cell-full.psbc");

#[test]
fn a_stripped_module_forks_closure_cells_without_compiling_source() {
    check_module(IMAGE, true);
}

#[test]
fn a_full_module_forks_closure_cells_without_compiling_source() {
    check_module(FULL, false);
}

fn check_module(bytes: &[u8], stripped: bool) {
    let compiled = CompiledModule::from_bytes(bytes).expect("decode effect-cell.js");
    assert_eq!(compiled.is_source_stripped(), stripped);
    let mut session = LiveSession::start_boot_only(&Runtime::make(), &ProgramOptions::new())
        .expect("start from the runtime image");
    let result = session
        .eval_compiled(&compiled)
        .json()
        .expect("run effect-cell.js");
    assert_eq!(result, serde_json::json!([17, 19]));
}
