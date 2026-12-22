FROM --platform=$BUILDPLATFORM node:26-slim AS website

WORKDIR /build/frontend

COPY frontend/package.json frontend/package-lock.json frontend/tsconfig.base.json ./
COPY frontend/sync-client/package.json ./sync-client/
COPY frontend/web-app/package.json ./web-app/
RUN npm ci -w sync-client -w vaultlink-web

COPY frontend/sync-client/ ./sync-client/
COPY frontend/web-app/ ./web-app/
RUN npm run build -w vaultlink-web

FROM --platform=$BUILDPLATFORM rust:1.100.1-slim-trixie AS builder

WORKDIR /usr/src/backend

COPY sync-server/Cargo.toml sync-server/Cargo.lock sync-server/rust-toolchain.toml sync-server/build.rs ./
COPY sync-server/src/ src/
COPY --from=website /build/frontend/web-app/dist /usr/src/frontend/web-app/dist

# Build ARM binaries with native tools. Only the small runtime setup needs emulation.
ARG BUILDARCH
ARG TARGETARCH
RUN set -eu; \
    if [ "$BUILDARCH" = "$TARGETARCH" ]; then \
        cargo build --locked --release; \
        cp target/release/sync_server /sync_server; \
    else \
        case "$TARGETARCH" in \
            arm64) target=aarch64-unknown-linux-gnu; gcc=aarch64-linux-gnu; libc=arm64 ;; \
            arm) target=armv7-unknown-linux-gnueabihf; gcc=arm-linux-gnueabihf; libc=armhf ;; \
            amd64) target=x86_64-unknown-linux-gnu; gcc=x86_64-linux-gnu; libc=amd64 ;; \
            *) echo "Unsupported target architecture: $TARGETARCH" >&2; exit 1 ;; \
        esac; \
        apt-get update; \
        apt-get install -y --no-install-recommends "gcc-$(echo "$gcc" | tr '_' '-')" "libc6-dev-$libc-cross"; \
        rustup target add "$target"; \
        cargo build --locked --release --target "$target" --config "target.$target.linker='$gcc-gcc'"; \
        cp "target/$target/release/sync_server" /sync_server; \
    fi

FROM debian:trixie-slim

LABEL org.opencontainers.image.authors="andras@schmelczer.dev"

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    ca-certificates curl && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --system --gid 10001 vaultlink && \
    useradd --system --uid 10001 --gid vaultlink --home-dir /data --no-create-home --shell /usr/sbin/nologin vaultlink && \
    mkdir -p /data && \
    chown vaultlink:vaultlink /data

COPY --from=builder /sync_server /app/sync_server

VOLUME /data
ENV VAULT_LINK_DEFAULT_HOST=0.0.0.0
EXPOSE 3000/tcp
WORKDIR /data
USER vaultlink

HEALTHCHECK --interval=30s --timeout=5s \
    CMD test "$(curl -fsS --noproxy '*' -o /dev/null -w '%{http_code}' http://localhost:3000/vaults/healthcheck/config)" = 200

ENTRYPOINT ["/app/sync_server"]
