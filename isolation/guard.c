// One trusted launcher per executable. Install limits before reading a request.
// No worker is selected from guest input, the environment or PATH.
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/time.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#include <sandbox.h>
#else
#include "linux.h"
#endif

// Hard wall-clock ceiling matching SDK maxLimits.timeoutMs (15 minutes).
#define MAX_WALL_MS 900000L
#define MONTY_BACKSTOP_MS 900500L

static void stop(void) { _exit(5); }
static void limit(int kind, rlim_t value) {
    struct rlimit old;
    if (getrlimit(kind, &old)) stop();
    if (old.rlim_max < value) value = old.rlim_max;
    if (setrlimit(kind, &(struct rlimit){value, value})) stop();
}

static long parse_wall_ms(const char *budget, long max_ms) {
    if (!budget || !budget[0]) stop();
    errno = 0;
    char *end = NULL;
    long value = strtol(budget, &end, 10);
    if (errno || !end || *end != '\0' || value < 1 || value > max_ms) stop();
    return value;
}

#ifdef __APPLE__
static int restrict_worker(const char *worker, const char *image, const char *strip, const char *lib) {
    // All interpolated strings are canonical paths from the installation.
    if (strpbrk(worker, "\"\\\n\r") ||
        (image && strpbrk(image, "\"\\\n\r")) ||
        (strip && strpbrk(strip, "\"\\\n\r")) ||
        (lib && strpbrk(lib, "\"\\\n\r"))) return -1;
    char profile[PATH_MAX * 6 + 1024];
    int size = snprintf(profile, sizeof profile,
        "(version 1)(deny default)(import \"dyld-support.sb\")"
        "(allow process-exec (literal \"%s\"))"
        "(allow file-read* file-map-executable (literal \"%s\") (literal \"%s\") (literal \"%s\")"
        " (subpath \"/usr/lib\") (subpath \"/System/Library\"))"
        "(allow file-read* (subpath \"%s\"))"
        "(allow file-read* file-write-data (literal \"/dev/null\"))"
        "(allow file-read-metadata)(allow sysctl-read)"
        "(allow mach-lookup (global-name \"com.apple.system.logger\"))",
        worker, worker,
        image ? image : "/dev/null",
        strip ? strip : "/dev/null",
        lib ? lib : "/dev/null");
    if (size < 0 || (size_t)size >= sizeof profile) return -1;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    return sandbox_init(profile, 0, NULL);
#pragma clang diagnostic pop
}
#endif

int main(int argc, char **argv) {
    if (argc < 1) stop();
    char raw[PATH_MAX], path[PATH_MAX], worker[PATH_MAX], lib[PATH_MAX];
    char image[PATH_MAX], strip_img[PATH_MAX];
#ifdef __APPLE__
    uint32_t size = sizeof raw;
    if (_NSGetExecutablePath(raw, &size)) stop();
#else
    ssize_t len = readlink("/proc/self/exe", raw, sizeof raw);
    if (len <= 0 || len >= (ssize_t)sizeof raw) stop();
    raw[len] = 0;
    pid_t parent = getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != parent) stop();
#endif
    if (!realpath(raw, path)) stop();
    char *name = strrchr(path, '/');
    if (!name) stop();
    *name++ = 0;
    int python = !strcmp(name, "husk-py");
    int ts = !strcmp(name, "husk-ts");
    int js = !strcmp(name, "husk-js");
    int wasm = python || ts || js;
    int monty = !strcmp(name, "husk-monty");
    if (snprintf(worker, sizeof worker, "%s/native/%s", path, wasm ? "husk-wasm" : name) >= PATH_MAX ||
        snprintf(lib, sizeof lib, "%s/stdlib", path) >= PATH_MAX) stop();
    if (wasm) {
        if (snprintf(image, sizeof image, "%s/native/%s.cwasm", path, python ? "py" : "js") >= PATH_MAX)
            stop();
        if (ts && snprintf(strip_img, sizeof strip_img, "%s/native/strip.cwasm", path) >= PATH_MAX)
            stop();
    }

    if (chdir("/") || signal(SIGALRM, SIG_DFL) == SIG_ERR) stop();
    sigset_t unblock;
    sigemptyset(&unblock);
    sigaddset(&unblock, SIGALRM);
    if (sigprocmask(SIG_UNBLOCK, &unblock, NULL)) stop();
    // The hard backstop also covers startup, blocking RPC and a stalled parent.
    long ms = monty ? MONTY_BACKSTOP_MS : 5000L;
    const char *budget = getenv("HUSK_WALL_MS");
    if (budget) {
        ms = parse_wall_ms(budget, monty ? MONTY_BACKSTOP_MS : MAX_WALL_MS);
    }
    struct itimerval timer = {.it_value = {ms / 1000, (int)(ms % 1000) * 1000}};
    if (setitimer(ITIMER_REAL, &timer, NULL)) stop();
    limit(RLIMIT_CORE, 0);
    // Wasmtime uses anonymous memory files up to configured maxMemoryBytes (256 MiB ceiling).
    limit(RLIMIT_FSIZE, 256UL * 1024 * 1024);
    rlim_t cpu = (rlim_t)((ms + 999) / 1000);
    if (cpu < 1) cpu = 1;
    limit(RLIMIT_CPU, cpu);
    limit(RLIMIT_NOFILE, 64);
#ifndef __APPLE__
    limit(RLIMIT_AS, 1024UL * 1024 * 1024);
#endif
    if (restrict_worker(worker, wasm ? image : NULL, ts ? strip_img : NULL, python ? lib : NULL)) stop();
    char library[PATH_MAX + 32], img_env[PATH_MAX + 32], strip_env[PATH_MAX + 32];
    char *env[8];
    int envc = 0;
    env[envc++] = "TOKIO_WORKER_THREADS=1";
    env[envc++] = "MALLOC_ARENA_MAX=2";
    if (wasm) {
        env[envc++] = python ? "HUSK_MODE=py" : (ts ? "HUSK_MODE=ts" : "HUSK_MODE=js");
        snprintf(img_env, sizeof img_env, "HUSK_IMAGE=%s", image);
        env[envc++] = img_env;
    }
    if (ts) {
        snprintf(strip_env, sizeof strip_env, "HUSK_STRIP=%s", strip_img);
        env[envc++] = strip_env;
    }
    if (python) {
        snprintf(library, sizeof library, "HUSK_STDLIB=%s", lib);
        env[envc++] = library;
    }
    env[envc] = NULL;
    argv[0] = worker;
    execve(worker, argv, env);
    stop();
}
