use forkscript::Runtime;
use std::time::Instant;

fn main() {
    let runtime = Runtime::make();
    let mut samples = Vec::new();
    for iteration in 0..14 {
        let start = Instant::now();
        let outcome = runtime.execute(include_str!("../../../script/bench/branching.js"));
        let seconds = start.elapsed().as_secs_f64();
        assert_eq!(outcome.result.unwrap(), serde_json::json!(8191));
        if iteration >= 5 {
            samples.push(8191.0 / seconds);
        }
    }
    println!("samples: {samples:?}");
    samples.sort_by(f64::total_cmp);
    println!("median: {} states/s", samples[4]);
}
