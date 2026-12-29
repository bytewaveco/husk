// Only our build embeds native code. No deserialization from requests or paths.
#include <wasmtime.h>
#include <wasi.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>
#include <stdlib.h>

#ifdef __APPLE__
#define SECTION ".section __TEXT,__const\n"
#else
#define SECTION ".section .rodata\n.global _image_start, _image_end\n"
#define image_start _image_start
#define image_end _image_end
#define strip_start _strip_start
#define strip_end _strip_end
#endif
#if HUSK_PYTHON
#define IMAGE ".runtime/py.cwasm"
static const char *argv[] = {"python", "-I", "-B", "-S", "-"};
#else
#define IMAGE ".runtime/js.cwasm"
static const char *argv[] = {"qjs", "-m", "-"};
#endif
__asm__(SECTION
        ".p2align 14\n_image_start:\n.incbin \"" IMAGE "\"\n_image_end:\n");
extern const unsigned char image_start[], image_end[];

#if HUSK_TYPESCRIPT
__asm__(SECTION
#ifndef __APPLE__
        ".global _strip_start, _strip_end\n"
#endif
        ".p2align 14\n_strip_start:\n.incbin \".runtime/strip.cwasm\"\n_strip_end:\n");
extern const unsigned char strip_start[], strip_end[];
#endif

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
    const unsigned char *start = image_start, *end = image_end;
    char *script = NULL;
#if HUSK_TYPESCRIPT
    if (mode == 2) {
        start = strip_start;
        end = strip_end;
    } else
#endif
    if (mode != HUSK_PYTHON) return -1;
    int64_t result = -5;
    wasm_config_t *cfg = wasm_config_new();
    wasmtime_config_consume_fuel_set(cfg, true);
    wasmtime_config_memory_reservation_set(cfg, 67108864);
    wasmtime_config_memory_guard_size_set(cfg, 65536);
    wasm_engine_t *engine = wasm_engine_new_with_config(cfg);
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
    if ((error = wasmtime_module_deserialize(engine, start,
            (uintptr_t)end - (uintptr_t)start, &module))) goto done;

    // Only CPython gets the read-only packaged standard library.
    wasi_config_t *wasi = wasi_config_new();
#if HUSK_PYTHON
    const char *lib = getenv("HUSK_STDLIB");
    if (!lib || !wasi_config_preopen_dir(wasi, lib, "/lib", false)) {
        wasi_config_delete(wasi);
        goto done;
    }
#endif
    bool configured;
    if (rpc) {
        // -e/-c takes the wrapper, leaving the guest input stream for replies.
        script = strndup((const char *)source, length);
        if (!script || strlen(script) != length || dup2(3, STDIN_FILENO) < 0) {
            wasi_config_delete(wasi);
            goto done;
        }
#if HUSK_PYTHON
        const char *args[] = {"python","-I","-B","-S","-c",script};
#else
        const char *args[] = {"qjs","--std","-e",script};
#endif
        configured = wasi_config_set_argv(wasi, sizeof(args)/sizeof(args[0]), args);
        wasi_config_inherit_stdin(wasi);
        wasi_config_set_stderr_custom(wasi, rpc_write, NULL, NULL);
    } else {
        configured = wasi_config_set_argv(wasi, sizeof(argv)/sizeof(argv[0]), argv);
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
    wasm_engine_delete(engine);
    return result;
}
