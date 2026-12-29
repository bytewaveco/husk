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
#define LIBDIR "/lib/aarch64-linux-gnu/"
#elif defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#define LIBDIR "/lib/x86_64-linux-gnu/"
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
    struct landlock_path_beneath_attr rule = {.allowed_access=rights, .parent_fd=fd};
    int rc = syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &rule, 0);
    close(fd);
    return rc;
}

static int restrict_worker(const char *worker, const char *lib) {
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) < 3) return -1;
    // ABI 3 covers all filesystem rights through TRUNCATE (bit 14).
    struct landlock_ruleset_attr attr = {.handled_access_fs=(1ULL << 15) - 1};
    int rules = syscall(SYS_landlock_create_ruleset, &attr, sizeof attr, 0);
    if (rules < 0) return -1;
    uint64_t read = LANDLOCK_ACCESS_FS_READ_FILE;
    if (grant(rules, worker, read | LANDLOCK_ACCESS_FS_EXECUTE) ||
        grant(rules, LIBDIR "libc.so.6", read) ||
        grant(rules, LIBDIR "libm.so.6", read) ||
        grant(rules, LIBDIR "libgcc_s.so.1", read) ||
        grant(rules, LIBDIR "libpthread.so.0", read) ||
        grant(rules, LIBDIR "libdl.so.2", read) ||
        grant(rules, "/dev/null", read | LANDLOCK_ACCESS_FS_WRITE_FILE) ||
#ifdef __x86_64__
        grant(rules, "/lib64/ld-linux-x86-64.so.2", read | LANDLOCK_ACCESS_FS_EXECUTE) ||
#else
        grant(rules, "/lib/ld-linux-aarch64.so.1", read | LANDLOCK_ACCESS_FS_EXECUTE) ||
#endif
        (lib && grant(rules, lib, read | LANDLOCK_ACCESS_FS_READ_DIR)) ||
        syscall(SYS_landlock_restrict_self, rules, 0)) return -1;
    close(rules);
    return filter_syscalls();
}
