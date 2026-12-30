// Only trusted precompiled images chosen by the launcher are mapped.
// No deserialization from requests, user paths, or inherited environment.
#include <wasmtime.h>
#include <wasi.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>

static wasm_engine_t *shared_engine = NULL;
static uint64_t last_fuel_remaining = 0;

uint64_t husk_fuel_remaining(void) {
    return last_fuel_remaining;
}

static void release_engine(void) {
    if (shared_engine) {
        wasm_engine_delete(shared_engine);
        shared_engine = NULL;
    }
}

static wasm_engine_t *get_engine(void) {
    if (shared_engine) return shared_engine;
    wasm_config_t *cfg = wasm_config_new();
    if (!cfg) return NULL;
    wasmtime_config_consume_fuel_set(cfg, true);
    wasmtime_config_memory_reservation_set(cfg, 268435456);
    wasmtime_config_memory_reservation_for_growth_set(cfg, 0);
    wasmtime_config_memory_guard_size_set(cfg, 65536);
    wasmtime_config_native_unwind_info_set(cfg, false);
    shared_engine = wasm_engine_new_with_config(cfg);
    if (shared_engine) atexit(release_engine);
    return shared_engine;
}

static bool write_all_fd(int fd, const unsigned char *data, size_t len) {
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = write(fd, data + offset, len - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        offset += (size_t)n;
    }
    return true;
}

// ASCII control markers used strictly between Husk wrappers and this adapter:
// - 0x1E (Record Separator) begins an RPC request frame routed to fd 3 (ended by '\n').
// - 0x1F (Unit Separator) resets earlier stderr noise before an authoritative diagnostic.
// Both markers are recognized at any byte position outside an active RPC frame so
// unterminated guest stderr writes can never swallow a subsequent RPC request.
#define HUSK_RPC_MARKER 0x1e
#define HUSK_DIAG_MARKER 0x1f

struct diag {
    unsigned char buf[4096];
    size_t used;
    bool is_rpc_line;
    bool rpc_enabled;
};

static void append_diag(struct diag *d, const unsigned char *data, size_t len) {
    if (d->used >= sizeof(d->buf) - 1 || len == 0) return;
    size_t avail = sizeof(d->buf) - 1 - d->used;
    size_t take = len < avail ? len : avail;
    memcpy(d->buf + d->used, data, take);
    d->used += take;
}

static ptrdiff_t handle_stderr(void *opaque, const unsigned char *data, size_t len) {
    struct diag *d = (struct diag *)opaque;
    size_t pos = 0;
    while (pos < len) {
        if (d->is_rpc_line) {
            const unsigned char *nl = memchr(data + pos, '\n', len - pos);
            size_t chunk = nl ? (size_t)(nl - (data + pos)) + 1 : len - pos;
            if (!write_all_fd(3, data + pos, chunk)) return -1;
            if (nl) d->is_rpc_line = false;
            pos += chunk;
            continue;
        }
        // Outside an active RPC frame, scan up to the next 0x1E or 0x1F marker.
        size_t next = pos;
        while (next < len) {
            unsigned char c = data[next];
            if ((d->rpc_enabled && c == HUSK_RPC_MARKER) || c == HUSK_DIAG_MARKER) break;
            next++;
        }
        if (next > pos) {
            append_diag(d, data + pos, next - pos);
            pos = next;
        }
        if (pos < len) {
            unsigned char marker = data[pos++];
            if (d->rpc_enabled && marker == HUSK_RPC_MARKER) {
                d->is_rpc_line = true;
                const unsigned char at = '@';
                if (!write_all_fd(3, &at, 1)) return -1;
            } else if (marker == HUSK_DIAG_MARKER) {
                d->used = 0;
            }
        }
    }
    return (ptrdiff_t)len;
}

struct output {
    unsigned char *ptr;
    size_t size, used;
    bool exceeded;
};

static ptrdiff_t collect(void *opaque, const unsigned char *data, size_t len) {
    struct output *out = opaque;
    if (len > out->size - out->used) {
        out->exceeded = true;
        return -1;
    }
    if (len) memcpy(out->ptr + out->used, data, len);
    out->used += len;
    return (ptrdiff_t)len;
}

static bool diag_contains(const struct diag *d, const char *needle) {
    return d->used > 0 && strstr((const char *)d->buf, needle) != NULL;
}

static void record_wasmtime_error(struct diag *d, const wasmtime_error_t *error) {
    if (!error || d->used > 0) return;
    wasm_name_t msg;
    wasmtime_error_message(error, &msg);
    if (msg.size > 0 && msg.data) {
        append_diag(d, (const unsigned char *)msg.data, msg.size);
    }
    wasm_byte_vec_delete(&msg);
}

// Single-shot process. Borrow buffers only until store deletion.
// Return codes:
//   >= 0: output byte length written into `bytes`
//     -1: invalid
//     -2: guest error
//     -3: output overflow
//     -4: out of fuel
//     -5: runtime error
//     -6: syntax error
//     -7: memory limit exceeded
int64_t husk_execute(uint8_t mode, uint8_t rpc, uint64_t fuel, uint64_t memory,
                     const uint8_t *source, size_t length,
                     uint8_t *bytes, size_t capacity) {
    const char *husk_mode = getenv("HUSK_MODE");
    if (!husk_mode) return -5;
    bool is_python = !strcmp(husk_mode, "py");
    bool is_ts = !strcmp(husk_mode, "ts");
    bool is_js = !strcmp(husk_mode, "js");
    const char *image_path = NULL;
    if (mode == 2) {
        if (!is_ts) return -1;
        image_path = getenv("HUSK_STRIP");
    } else if (mode == 1) {
        if (!is_python) return -1;
        image_path = getenv("HUSK_IMAGE");
    } else if (mode == 0) {
        if (!is_js && !is_ts) return -1;
        image_path = getenv("HUSK_IMAGE");
    } else {
        return -1;
    }
    if (!image_path) return -5;

    int64_t result = -5;
    last_fuel_remaining = 0;
    char *script = NULL;
    char mem_limit[32];
    uint64_t mem_kib = memory / 1024;
    if (mem_kib < 1024) mem_kib = 1024;
    snprintf(mem_limit, sizeof mem_limit, "%llu", (unsigned long long)mem_kib);

    wasm_engine_t *engine = get_engine();
    if (!engine) return result;
    wasmtime_linker_t *linker = wasmtime_linker_new(engine);
    wasmtime_store_t *store = wasmtime_store_new(engine, NULL, NULL);
    wasmtime_context_t *ctx = wasmtime_store_context(store);
    wasmtime_module_t *module = NULL;
    wasm_trap_t *trap = NULL;
    wasmtime_error_t *error = NULL;
    struct output out = { bytes, capacity, 0, false };
    struct diag diag;
    memset(&diag, 0, sizeof diag);
    diag.is_rpc_line = false;
    diag.rpc_enabled = (rpc != 0);

    wasmtime_store_limiter(store, (int64_t)memory, 65536, 1, 1, 1);
    if ((error = wasmtime_context_set_fuel(ctx, fuel))) goto done;
    if ((error = wasmtime_module_deserialize_file(engine, image_path, &module))) goto done;

    // Only CPython gets the read-only packaged standard library.
    wasi_config_t *wasi = wasi_config_new();
    if (is_python) {
        const char *lib = getenv("HUSK_STDLIB");
        if (!lib || !wasi_config_preopen_dir(wasi, lib, "/lib", false)) {
            wasi_config_delete(wasi);
            goto done;
        }
    }
    bool configured;
    if (rpc) {
        // -e/-c takes the wrapper, leaving the guest input stream for replies.
        script = strndup((const char *)source, length);
        if (!script || strlen(script) != length || dup2(3, STDIN_FILENO) < 0) {
            wasi_config_delete(wasi);
            goto done;
        }
        if (is_python) {
            const char *args[] = {"python", "-I", "-B", "-S", "-c", script};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        } else {
            const char *args[] = {"qjs", "--memory-limit", mem_limit, "--std", "-e", script};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        }
        wasi_config_inherit_stdin(wasi);
    } else {
        if (is_python) {
            const char *args[] = {"python", "-I", "-B", "-S", "-"};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        } else if (mode == 2) {
            const char *args[] = {"strip"};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        } else {
            const char *args[] = {"qjs", "--memory-limit", mem_limit, "--std", "-C", "-"};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        }
        wasm_byte_vec_t input;
        wasm_byte_vec_new(&input, length, (const char *)source);
        wasi_config_set_stdin_bytes(wasi, &input);
    }
    if (!configured) { wasi_config_delete(wasi); goto done; }
    wasi_config_set_stderr_custom(wasi, handle_stderr, &diag, NULL);
    wasi_config_set_stdout_custom(wasi, collect, &out, NULL);
    if ((error = wasmtime_context_set_wasi(ctx, wasi))) goto done;
    if ((error = wasmtime_linker_define_wasi(linker))) goto done;
    wasmtime_instance_t instance;
    if ((error = wasmtime_linker_instantiate(linker, ctx, module, &instance, &trap)) || trap) {
        record_wasmtime_error(&diag, error);
        diag.buf[diag.used] = '\0';
        if (diag_contains(&diag, "memory") || diag_contains(&diag, "minimum")) {
            result = -7;
        }
        goto done;
    }
    wasmtime_extern_t entry;
    if (!wasmtime_instance_export_get(ctx, &instance, "_start", 6, &entry) ||
        entry.kind != WASMTIME_EXTERN_FUNC) goto done;
    error = wasmtime_func_call(ctx, &entry.of.func, NULL, 0, NULL, 0, &trap);
    wasmtime_extern_delete(&entry);
    uint64_t fuel_left = 0;
    if (!wasmtime_context_get_fuel(ctx, &fuel_left)) {
        last_fuel_remaining = fuel_left;
    }
    int status = 0;
    bool has_exit = error && wasmtime_error_exit_status(error, &status);
    wasmtime_trap_code_t code;
    diag.buf[diag.used] = '\0';
    if (out.exceeded) {
        result = -3;
    } else if (trap && wasmtime_trap_code(trap, &code) && code == WASMTIME_TRAP_CODE_OUT_OF_FUEL) {
        result = -4;
    } else if (has_exit && status == 0) {
        result = (int64_t)out.used;
    } else if (mode == 2 && (trap || error)) {
        result = -6;
    } else if (has_exit && status == 6) {
        // Wrapper-classified syntax error.
        result = -6;
    } else if (has_exit && status == 7) {
        // Wrapper-classified memory allocation error.
        result = -7;
    } else if (has_exit && status == 2) {
        // Wrapper-classified ordinary guest error; never reclassify by message text.
        result = -2;
    } else if (trap || error) {
        // Uncaught engine exit (e.g. status 1 or trap): classify engine-level OOM only.
        if (diag_contains(&diag, "InternalError: out of memory\n") ||
            (diag_contains(&diag, "Fatal Python error:") &&
             diag_contains(&diag, "memory allocation failed")) ||
            diag_contains(&diag, "MemoryError")) {
            result = -7;
        } else {
            if (diag.used == 0) record_wasmtime_error(&diag, error);
            result = -2;
        }
    } else {
        result = (int64_t)out.used;
    }
done:
    if (result < 0 && diag.used > 0) {
        (void)write_all_fd(STDERR_FILENO, diag.buf, diag.used);
    }
    free(script);
    if (error) wasmtime_error_delete(error);
    if (trap) wasm_trap_delete(trap);
    if (module) wasmtime_module_delete(module);
    wasmtime_store_delete(store);
    wasmtime_linker_delete(linker);
    return result;
}
