// WASI guest shim. Source and diagnostics stay inside the disposable worker.
use std::io::{self, Read, Write};
use swc_common::{
    errors::{Handler, HANDLER},
    Globals, GLOBALS,
};

const MAX_SOURCE_BYTES: u64 = 1_048_576;

fn main() {
    let mut body = String::new();
    if let Err(err) = io::stdin().take(MAX_SOURCE_BYTES + 1).read_to_string(&mut body) {
        let _ = writeln!(io::stderr(), "SyntaxError: invalid UTF-8 TypeScript source: {err}");
        std::process::exit(1);
    }
    if body.len() as u64 > MAX_SOURCE_BYTES {
        let _ = writeln!(
            io::stderr(),
            "Source code exceeds maximum size of {MAX_SOURCE_BYTES} bytes."
        );
        std::process::exit(1);
    }
    let prefix = "async function run(input){\n";
    let handler = Handler::with_emitter_writer(Box::new(io::stderr()), None);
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
        if !handler.has_errors() {
            let _ = writeln!(io::stderr(), "SyntaxError: TypeScript type stripping failed");
        }
        std::process::exit(1);
    };
    if handler.has_errors() {
        std::process::exit(1);
    }
    let Some(js) = output
        .code
        .strip_prefix(prefix)
        .and_then(|s| s.strip_suffix("\n}"))
    else {
        let _ = writeln!(io::stderr(), "SyntaxError: TypeScript function body could not be parsed");
        std::process::exit(1);
    };
    io::stdout().write_all(js.as_bytes()).unwrap();
}
