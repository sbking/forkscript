//! ForkScript: a confined, JavaScript/TypeScript bytecode VM with algebraic effects, multi-shot transactional worlds, and authenticated portable continuations, embeddable in Rust.
//!
//! This crate is the Rust implementation of the language whose reference is the TypeScript package in `src/` of
//! this repository: [`Runtime`] is `Runtime.make`, [`HostFunction`] is `Host.fn`, [`DurableFunction`] is `Host.durableFn`,
//! [`Namespace`] is `Host.namespace`, [`Failure`] is `Host.fail` and `Host.missing`, and [`Program`] is
//! `runtime.program`. Host work is a [`Future`] instead of an Effect; [`Runtime::execute_async`]
//! runs on any executor, and [`Runtime::execute`] drives it on the calling thread.
//!
//! The public API below is shared with the benchmark and conformance harnesses, so change it only together with them.

#![deny(unsafe_code)]

mod accessors;
mod builtins;
mod bytecode;
mod classes;
mod collector;
mod compiler;
mod conversion;
mod convert;
mod cpu;
mod cross;
mod data;
mod diagnostic;
mod effects;
mod exec;
#[cfg(feature = "gc-stats")]
mod gc;
mod heap;
mod host;
mod host_function;
mod iteration;
mod live_session;
pub mod locale;
mod module_bytes;
mod native;
mod nesting;
mod object;
mod offload;
mod ops;
mod program;
mod promise;
mod reach;
mod relocate;
mod run;
mod runtime;
mod seal;
mod session;
mod snapshot;
mod stack;
mod streaming;
mod strings;
#[cfg(feature = "test262")]
#[doc(hidden)]
pub mod test262;
#[allow(unsafe_code)]
pub mod thread_clock;
mod time;
mod value;
mod vm;
mod worlds;

pub use compiler::DEFAULT_MAX_SOURCE_BYTES;
pub use convert::MAX_VALUE_DEPTH_LIMIT;
pub use data::Data;
pub use diagnostic::{Clock, Diagnostic, DiagnosticKind, Interrupted, Limits};
pub use exec::BoxFuture;
#[cfg(feature = "gc-stats")]
#[doc(hidden)]
pub use gc::HeapStats;
pub use host_function::{
    Call, CallType, DurableCall, DurableFunction, Failure, HostContinuation, HostEffect, HostError,
    HostFunction, HostResult, HostString, HostValue, Namespace, Resolved, Returned, SnapshotHooks,
    TypedArray, TypedKind,
};
pub use live_session::{LiveSession, Root};
pub use module_bytes::DecodeError;
pub use program::{Program, RunOutcome, RunningCall, SuspendError, Suspended, Suspender};
pub use run::{Code, Compiled, CompiledModule};
pub use runtime::{
    Outcome, ProgramOptions, Run, Runtime, Translate, TranslateFunctions, TranslatePromises,
};
pub use serde_json::Value as Json;
pub use session::{Args, HostCtx, Session, Val};
pub use snapshot::{Snapshot, SnapshotError, from_bytes, to_bytes};
pub use streaming::{HttpBody, StreamingResponse};

/// The names bound in every program before its host globals, the reference's `globalNames`.
pub fn global_names() -> &'static [&'static str] {
    host::GLOBAL_NAMES
}
