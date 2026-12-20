// Check the simulated disk bytes independently of SQLite's recovery logic.
#define _GNU_SOURCE
#include <assert.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define NAME "0000000000000000000000000000000000000000000000000000000000000000.sqlite-wal"

static const char live[] = "/db/vaults/vaults/" NAME;
static const char media[] = "/tmp/vl-media/" NAME;

static void check_image(const char *bytes, size_t size) {
    char actual[2048];
    int file = open(media, O_RDONLY);
    assert(file >= 0);

    ssize_t n = read(file, actual, sizeof(actual));
    assert(n == (ssize_t)size && !memcmp(actual, bytes, size));
    assert(close(file) == 0);
}

int main(void) {
    char clean[1536], dirty[900], expected[1536];
    memset(clean, 'a', sizeof(clean));
    memset(dirty, 'b', sizeof(dirty));

    int fd = open(live, O_RDWR|O_CREAT|O_TRUNC, 0600);
    assert(fd >= 0);

    assert(pwrite(fd, clean, sizeof(clean), 0) == sizeof(clean));
    assert(fdatasync(fd) == 0);
    check_image(clean, sizeof(clean));

    assert(pwrite(fd, dirty, sizeof(dirty), 500) == sizeof(dirty));
    memcpy(expected, clean, sizeof(clean));
    if (!strcmp(getenv("VL_POWER_PROFILE"), "sector-prefix"))
        memcpy(expected+500, dirty, 12); // exactly the rest of the first sector
    check_image(expected, sizeof(expected));

    assert(ftruncate(fd, 1000) == 0);
    check_image(expected, sizeof(expected));

    assert(fsync(fd) == 0);
    memcpy(expected+500, dirty, sizeof(dirty));
    check_image(expected, 1000);

    assert(close(fd) == 0);
    assert(unlink(live) == 0 && access(media, F_OK) < 0);

    return 0;
}
