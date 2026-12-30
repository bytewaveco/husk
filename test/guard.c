// Policy conformance fixture. Only exercises resources created by the test.
#include <fcntl.h>
#include <stdlib.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <unistd.h>
static int capped(int kind, rlim_t max) {
    struct rlimit r;
    return !getrlimit(kind,&r) && r.rlim_max <= max;
}
int main(int argc, char **argv) {
    if (argc == 1) { sleep(3); return 10; }
    if (getenv("HUSK_MARKER")) return 11;
    if (open(argv[1],O_RDONLY) >= 0 || open(argv[1],O_WRONLY) >= 0 || open(argv[1],O_WRONLY|O_TRUNC) >= 0) return 12;
    if (!capped(RLIMIT_CORE,0) || !capped(RLIMIT_NOFILE,64) || !capped(RLIMIT_CPU,5)) return 13;
#ifdef __linux__
    if (!capped(RLIMIT_AS,1024UL*1024*1024)) return 14;
    if (socket(AF_INET,SOCK_STREAM,0) >= 0) return 15;
#endif
    return 0;
}
