// Test-only Linux interposer, loaded only for scenarios arming a server gate.
// SQLite's native unix VFS issues positioned writes and syncs against the real
// files. A one-shot rule can interrupt the call on either side of the syscall.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static const char *rule_file = "/tmp/vl-fault/rule";
static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static unsigned seen;

static int checkpoint(int fd, const char *phase, const char *op) {
    int saved_errno = errno;
    if (access(rule_file, F_OK) != 0) { errno = saved_errno; return 0; }

    char link[64], path[512];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t length = readlink(link, path, sizeof(path)-1);
    if (length < 0) { errno = saved_errno; return 0; }
    path[length] = '\0';

    const char *kind = NULL;
    if (length >= 4 && strcmp(path+length-4, "-wal") == 0) kind = "wal";
    else if (length >= 7 && strcmp(path+length-7, ".sqlite") == 0) kind = "db";
    if (!kind) { errno = saved_errno; return 0; }

    char when[16], target[16], operation[16], effect[16];
    unsigned nth, generation;
    int matched = 0;

    pthread_mutex_lock(&lock);
    FILE *rule = fopen(rule_file, "r");
    if (rule) {
        if (fscanf(rule,"%15s%15s%15s%15s%u%u",when,target,operation,effect,&nth,&generation)==6 &&
            strcmp(phase,when)==0 && strcmp(kind,target)==0 && strcmp(op,operation)==0 &&
            ++seen == nth) {
            matched = rename(rule_file,"/tmp/vl-fault/hit")==0;
            seen = 0;
        }
        fclose(rule);
    }
    pthread_mutex_unlock(&lock);

    if (matched) {
        if (strcmp(effect,"hold")==0) {
            char release[64];
            snprintf(release, sizeof(release), "/tmp/vl-fault/release-%u", generation);
            while (access(release,F_OK)!=0) usleep(1000);
        } else {
            errno = strcmp(effect,"ENOSPC")==0 ? ENOSPC : EIO;
            return -1;
        }
    }

    errno = saved_errno;
    return 0;
}

// A separate test device image survives the service process. Publish the full
// file only after its real sync succeeds. SQLite uses one DB directory and the
// unix VFS on the 64-bit Linux targets supported by this runner.
static pthread_mutex_t media_lock = PTHREAD_MUTEX_INITIALIZER;
static const char *profile;

__attribute__((constructor)) static void configure_media(void) {
    profile = getenv("VL_POWER_PROFILE");
}

static void media_failure(const char *operation) {
    perror(operation);
    _exit(114);
}

static int media_name(const char *path, char dest[512]) {
    const char *prefix = "/db/vaults/vaults/";
    if (!profile || strncmp(path, prefix, strlen(prefix)) != 0) return 0;

    const char *name = path + strlen(prefix);
    size_t hash_len = strspn(name, "0123456789abcdef");
    if (hash_len != 64) return 0;

    const char *suffix = name + hash_len;
    if (strcmp(suffix, ".sqlite") && strcmp(suffix, ".sqlite-wal") &&
        strcmp(suffix, ".sqlite-journal")) return 0;

    snprintf(dest, 512, "/tmp/vl-media/%s", name);
    return 1;
}

static int media_fd(int fd, char dest[512]) {
    if (!profile) return 0;

    char link[64], path[512];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t n = readlink(link, path, sizeof(path)-1);
    if (n < 0 || n == (ssize_t)sizeof(path)-1) return 0;

    path[n] = 0;
    return media_name(path, dest);
}

static void publish_sync(int fd, const char *dest) {
    const char *temp = "/tmp/vl-media/.syncing";
    int out = open(temp, O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC, 0600);
    if (out < 0) media_failure("open durable image");

    char block[16384];
    off_t at = 0;

    for (;;) {
        ssize_t n = pread(fd, block, sizeof(block), at);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) media_failure("read synced SQLite file");
        if (!n) break;

        for (ssize_t pos = 0; pos < n;) {
            ssize_t written = write(out, block+pos, (size_t)(n-pos));
            if (written < 0 && errno == EINTR) continue;
            if (written <= 0) media_failure("write durable image");
            pos += written;
        }
        at += n;
    }

    if (close(out) || rename(temp, dest)) media_failure("publish durable image");
}

ssize_t pwrite64(int fd, const void *buf, size_t count, off64_t offset) {
    if (checkpoint(fd,"before","write") < 0) return -1;

    char dest[512];
    int tracked = media_fd(fd, dest);
    if (tracked) pthread_mutex_lock(&media_lock);

    ssize_t n = syscall(SYS_pwrite64,fd,buf,count,offset);
    int saved = errno;

    if (tracked) {
        if (n > 0 && strcmp(profile, "sector-prefix") == 0) {
            // Persist just the part of this write in its first 512-byte sector.
            ssize_t prefix = 512 - offset % 512;
            if (prefix > n) prefix = n;

            int out = open(dest, O_WRONLY|O_CREAT|O_CLOEXEC, 0600);
            if (out < 0 || syscall(SYS_pwrite64,out,buf,prefix,offset) != prefix ||
                close(out)) media_failure("persist dirty sector");
        }
        pthread_mutex_unlock(&media_lock);
    }

    errno = saved;
    if (tracked && n > 512 - offset % 512 && strcmp(profile, "sector-prefix") == 0 &&
        checkpoint(fd, "after", "sector") < 0) return -1;
    if (n >= 0 && checkpoint(fd,"after","write") < 0) return -1;

    return n;
}

ssize_t pwrite(int fd, const void *buf, size_t count, off_t offset) {
    return pwrite64(fd,buf,count,offset);
}

static int sync_file(int fd, long number) {
    if (checkpoint(fd,"before","sync") < 0) return -1;

    char dest[512];
    int tracked = media_fd(fd, dest);
    if (tracked) pthread_mutex_lock(&media_lock);

    int rc = (int)syscall(number,fd);
    int saved = errno;

    if (tracked) {
        if (rc == 0) publish_sync(fd, dest);
        pthread_mutex_unlock(&media_lock);
    }

    errno = saved;
    if (rc==0 && checkpoint(fd,"after","sync") < 0) return -1;

    return rc;
}

int fsync(int fd) { return sync_file(fd,SYS_fsync); }

int fdatasync(int fd) { return sync_file(fd,SYS_fdatasync); }

int ftruncate64(int fd, off64_t length) {
    char dest[512];
    int tracked = media_fd(fd, dest);
    if (tracked) pthread_mutex_lock(&media_lock);

    int rc = (int)syscall(SYS_ftruncate, fd, length);
    int saved = errno;

    if (tracked) pthread_mutex_unlock(&media_lock);
    errno = saved;
    return rc;
}

int ftruncate(int fd, off_t length) { return ftruncate64(fd, length); }

int unlink(const char *path) {
    char dest[512];
    int tracked = media_name(path, dest);
    if (tracked) pthread_mutex_lock(&media_lock);

    int rc = (int)syscall(SYS_unlinkat, AT_FDCWD, path, 0);
    int saved = errno;

    if (tracked) {
        if (rc == 0 && syscall(SYS_unlinkat, AT_FDCWD, dest, 0) < 0 &&
            errno != ENOENT) media_failure("remove durable file");
        pthread_mutex_unlock(&media_lock);
    }

    errno = saved;
    return rc;
}
