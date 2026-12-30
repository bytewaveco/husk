// Only trusted precompiled images chosen by the launcher are mapped.
// No deserialization from requests, user paths, or inherited environment.
#include <wasmtime.h>
#include <wasi.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>

static wasm_engine_t *shared_engine = NULL;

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
    wasmtime_config_memory_reservation_set(cfg, 67108864);
    wasmtime_config_memory_guard_size_set(cfg, 65536);
    wasmtime_config_native_unwind_info_set(cfg, false);
    shared_engine = wasm_engine_new_with_config(cfg);
    if (shared_engine) atexit(release_engine);
    return shared_engine;
}

// fd 3 is the SDK's private request/reply pipe. No host terminal is inherited.
static ptrdiff_t rpc_write(void *unused, const unsigned char *data, size_t len) {
    (void)unused;
    size_t offset = 0;
    while (offset < len) {
        ssize_t n = write(3, data + offset, len - offset);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        offset += n;
    }
    return len;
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
    return len;
}

// Single-shot process. Borrow buffers only until store deletion.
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
    char *script = NULL;
    wasm_engine_t *engine = get_engine();
    if (!engine) return result;
    wasmtime_linker_t *linker = wasmtime_linker_new(engine);
    wasmtime_store_t *store = wasmtime_store_new(engine, NULL, NULL);
    wasmtime_context_t *ctx = wasmtime_store_context(store);
    wasmtime_module_t *module = NULL;
    wasm_trap_t *trap = NULL;
    wasmtime_error_t *error = NULL;
    struct output out = { bytes, capacity, 0, false };
    wasmtime_store_limiter(store, memory, 65536, 1, 1, 1);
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
            const char *args[] = {"qjs", "--std", "-e", script};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        }
        wasi_config_inherit_stdin(wasi);
        wasi_config_set_stderr_custom(wasi, rpc_write, NULL, NULL);
    } else {
        if (is_python) {
            const char *args[] = {"python", "-I", "-B", "-S", "-"};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        } else if (mode == 2) {
            const char *args[] = {"strip"};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        } else {
            const char *args[] = {"qjs", "-m", "-"};
            configured = wasi_config_set_argv(wasi, sizeof(args) / sizeof(args[0]), args);
        }
        wasm_byte_vec_t input;
        wasm_byte_vec_new(&input, length, (const char *)source);
        wasi_config_set_stdin_bytes(wasi, &input);
    }
    if (!configured) { wasi_config_delete(wasi); goto done; }
    wasi_config_set_stdout_custom(wasi, collect, &out, NULL);
    if ((error = wasmtime_context_set_wasi(ctx, wasi))) goto done;
    if ((error = wasmtime_linker_define_wasi(linker))) goto done;
    wasmtime_instance_t instance;
    if ((error = wasmtime_linker_instantiate(linker, ctx, module, &instance, &trap)) || trap) goto done;
    wasmtime_extern_t entry;
    if (!wasmtime_instance_export_get(ctx, &instance, "_start", 6, &entry) ||
        entry.kind != WASMTIME_EXTERN_FUNC) goto done;
    error = wasmtime_func_call(ctx, &entry.of.func, NULL, 0, NULL, 0, &trap);
    wasmtime_extern_delete(&entry);
    int status = 0;
    wasmtime_trap_code_t code;
    if (out.exceeded) result = -3;
    else if (trap && wasmtime_trap_code(trap, &code) && code == WASMTIME_TRAP_CODE_OUT_OF_FUEL) result = -4;
    else if (trap || (error && (!wasmtime_error_exit_status(error, &status) || status))) result = -2;
    else result = (int64_t)out.used;
done:
    free(script);
    if (error) wasmtime_error_delete(error);
    if (trap) wasm_trap_delete(trap);
    if (module) wasmtime_module_delete(module);
    wasmtime_store_delete(store);
    wasmtime_linker_delete(linker);
    return result;
}
