#!/usr/bin/env bash

set -euo pipefail

src="$(cd "$(dirname "$0")" && pwd)"
builder="$(awk 'toupper($1) == "FROM" && $NF == "builder" { print $(NF-2); exit }' "$src/../../sync-server/Dockerfile")"

tar --format=ustar -C "$src" -cf - sqlite-probe.c media-test.c | docker run --rm -i --network none "$builder" bash -c '
    set -euo pipefail

    mkdir /src && tar -xf - -C /src
    cc -Wall -Wextra -Werror -fPIC -shared -pthread /src/sqlite-probe.c -o /tmp/probe.so
    cc -Wall -Wextra -Werror /src/media-test.c -o /tmp/test
    mkdir -p /db/vaults/vaults /tmp/vl-media
    for profile in discard sector-prefix; do
        VL_POWER_PROFILE="$profile" LD_PRELOAD=/tmp/probe.so /tmp/test
    done
'
