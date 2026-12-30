#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/sched.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>

#if defined(__aarch64__)
#define ARCH AUDIT_ARCH_AARCH64
#define MULTIARCH_LIBDIR "/lib/aarch64-linux-gnu/"
#define USR_MULTIARCH_LIBDIR "/usr/lib/aarch64-linux-gnu/"
#elif defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#define MULTIARCH_LIBDIR "/lib/x86_64-linux-gnu/"
#define USR_MULTIARCH_LIBDIR "/usr/lib/x86_64-linux-gnu/"
#else
#error unsupported Linux target
#endif

#define ALLOW(n) BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, __NR_##n, 0, 1), BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ALLOW)
#define DENY(e) BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ERRNO | (e))
static int filter_syscalls(void) {
    // No sockets, fork, ptrace, io_uring, process signalling or namespace APIs.
    // Permit threads only. ENOSYS makes libc use the inspectable clone ABI.
    struct sock_filter code[] = {
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, ARCH, 1, 0),
        BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, __NR_clone3, 0, 1), DENY(ENOSYS),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, __NR_clone, 0, 4),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP|BPF_JSET|BPF_K, CLONE_THREAD, 1, 0), DENY(EPERM),
        BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ALLOW),
        ALLOW(execve), ALLOW(exit), ALLOW(exit_group),
        ALLOW(read), ALLOW(write), ALLOW(readv), ALLOW(writev), ALLOW(pread64),
        ALLOW(lseek), ALLOW(close), ALLOW(dup), ALLOW(dup3), ALLOW(fcntl),
        ALLOW(fstat), ALLOW(newfstatat), ALLOW(statx), ALLOW(openat), ALLOW(openat2),
        ALLOW(getdents64), ALLOW(readlinkat), ALLOW(getcwd), ALLOW(faccessat),
        ALLOW(mmap), ALLOW(mremap), ALLOW(mprotect), ALLOW(munmap), ALLOW(madvise),
        ALLOW(membarrier), ALLOW(brk), ALLOW(memfd_create), ALLOW(ftruncate), ALLOW(futex), ALLOW(rseq),
        ALLOW(set_tid_address), ALLOW(set_robust_list), ALLOW(sched_getaffinity),
        ALLOW(getpid), ALLOW(gettid), ALLOW(getuid), ALLOW(geteuid), ALLOW(getgid), ALLOW(getegid),
        ALLOW(rt_sigaction), ALLOW(rt_sigprocmask), ALLOW(rt_sigreturn), ALLOW(sigaltstack),
        ALLOW(uname), ALLOW(getrandom), ALLOW(clock_gettime), ALLOW(clock_getres),
        ALLOW(sched_yield), ALLOW(clock_nanosleep), ALLOW(nanosleep), ALLOW(gettimeofday),
        ALLOW(getrusage), ALLOW(prlimit64), ALLOW(ppoll), ALLOW(eventfd2), ALLOW(epoll_create1),
        ALLOW(epoll_ctl), ALLOW(epoll_pwait), ALLOW(pipe2), ALLOW(ioctl),
#ifdef __x86_64__
        ALLOW(arch_prctl), ALLOW(access), ALLOW(poll), ALLOW(dup2), ALLOW(epoll_wait),
        ALLOW(readlink), ALLOW(stat), ALLOW(lstat), ALLOW(open),
#endif
        DENY(EPERM)
    };
    struct sock_fprog program = {sizeof code / sizeof code[0], code};
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

static int grant(int rules, const char *path, uint64_t rights) {
    int fd = open(path, O_PATH | O_CLOEXEC);
    if (fd < 0) return -1;
    struct landlock_path_beneath_attr rule = {.allowed_access = rights, .parent_fd = fd};
    int rc = syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(fd);
    return rc;
}

static int grant_lib(int rules, const char *soname, uint64_t rights, int required) {
    static const char *const dirs[] = {
        MULTIARCH_LIBDIR,
        USR_MULTIARCH_LIBDIR,
        "/lib64/",
        "/usr/lib64/",
        "/usr/lib/",
        "/lib/",
    };
    int granted = 0;
    char candidate[PATH_MAX];
    for (size_t i = 0; i < sizeof dirs / sizeof dirs[0]; i++) {
        if (snprintf(candidate, sizeof candidate, "%s%s", dirs[i], soname) >= PATH_MAX)
            return -1;
        if (grant(rules, candidate, rights) == 0) {
            granted = 1;
            break;
        }
        if (errno != ENOENT && errno != ENOTDIR) return -1;
    }
    return (granted || !required) ? 0 : -1;
}

static int grant_loader(int rules, uint64_t rights) {
#ifdef __x86_64__
    static const char *const loaders[] = {
        "/lib64/ld-linux-x86-64.so.2",
        "/usr/lib64/ld-linux-x86-64.so.2",
        MULTIARCH_LIBDIR "ld-linux-x86-64.so.2",
    };
#else
    static const char *const loaders[] = {
        "/lib/ld-linux-aarch64.so.1",
        "/usr/lib/ld-linux-aarch64.so.1",
        "/lib64/ld-linux-aarch64.so.1",
        MULTIARCH_LIBDIR "ld-linux-aarch64.so.1",
    };
#endif
    for (size_t i = 0; i < sizeof loaders / sizeof loaders[0]; i++) {
        if (grant(rules, loaders[i], rights) == 0) return 0;
        if (errno != ENOENT && errno != ENOTDIR) return -1;
    }
    return -1;
}

static int restrict_worker(const char *worker, const char *image, const char *strip, const char *lib) {
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return -1;
    long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 1) return -1;
    // Handle all filesystem access rights supported by the running kernel ABI (1..3).
    uint64_t handled = (1ULL << 13) - 1;
    if (abi >= 2) handled |= (1ULL << 13);
    if (abi >= 3) handled |= (1ULL << 14);
    struct landlock_ruleset_attr attr = {.handled_access_fs = handled};
    int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
    if (rules < 0) return -1;
    uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE;
    uint64_t rx = read | LANDLOCK_ACCESS_FS_EXECUTE;
    if (grant(rules, worker, rx) ||
        (image && grant(rules, image, rx)) ||
        (strip && grant(rules, strip, rx)) ||
        grant_lib(rules, "libc.so.6", read, 1) ||
        grant_lib(rules, "libm.so.6", read, 1) ||
        grant_lib(rules, "libgcc_s.so.1", read, 1) ||
        grant_lib(rules, "libpthread.so.0", read, 0) ||
        grant_lib(rules, "libdl.so.2", read, 0) ||
        grant(rules, "/dev/null", read | LANDLOCK_ACCESS_FS_WRITE_FILE) ||
        grant_loader(rules, rx) ||
        (lib && grant(rules, lib, read | LANDLOCK_ACCESS_FS_READ_DIR)) ||
        syscall(SYS_landlock_restrict_self, rules, 0)) {
        close(rules);
        return -1;
    }
    close(rules);
    return filter_syscalls();
}
