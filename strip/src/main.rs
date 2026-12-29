// WASI guest shim. Source and diagnostics stay inside the disposable worker.
use std::io::{self, Read, Write};
use swc_common::{
    errors::{Handler, HANDLER},
    Globals, GLOBALS,
};
fn main() {
    let mut body = String::new();
    io::stdin().take(65537).read_to_string(&mut body).unwrap();
    let prefix = "async function run(input){\n";
    let handler = Handler::with_emitter_writer(Box::new(io::sink()), None);
    let result = GLOBALS.set(&Globals::new(), || {
        HANDLER.set(&handler, || {
            swc_fast_ts_strip::operate(
                &Default::default(),
                &handler,
                format!("{prefix}{body}\n}}"),
                Default::default(),
            )
        })
    });
    let Ok(output) = result else {
        std::process::exit(1)
    };
    if handler.has_errors() {
        std::process::exit(1)
    }
    let Some(js) = output
        .code
        .strip_prefix(prefix)
        .and_then(|s| s.strip_suffix("\n}"))
    else {
        std::process::exit(1)
    };
    io::stdout().write_all(js.as_bytes()).unwrap();
}
