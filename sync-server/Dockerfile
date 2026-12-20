FROM --platform=$BUILDPLATFORM node:26-slim AS website

WORKDIR /build/frontend

COPY frontend/package.json frontend/package-lock.json frontend/tsconfig.base.json ./
COPY frontend/sync-client/package.json ./sync-client/
COPY frontend/web-app/package.json ./web-app/
RUN npm ci -w sync-client -w vaultlink-web

COPY frontend/sync-client/ ./sync-client/
COPY frontend/web-app/ ./web-app/
RUN npm run build -w vaultlink-web

FROM rust:1.100.1-slim-trixie AS builder

WORKDIR /usr/src/backend

COPY sync-server/Cargo.toml sync-server/Cargo.lock sync-server/rust-toolchain.toml sync-server/build.rs ./
COPY sync-server/src/ src/
COPY --from=website /build/frontend/web-app/dist /usr/src/frontend/web-app/dist

RUN cargo build --locked --release

FROM debian:trixie-slim

LABEL org.opencontainers.image.authors="andras@schmelczer.dev"

RUN apt-get update && \
    apt-get install -y --no-install-recommends \
    ca-certificates && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/* && \
    groupadd --system --gid 10001 vaultlink && \
    useradd --system --uid 10001 --gid vaultlink --home-dir /data --no-create-home --shell /usr/sbin/nologin vaultlink && \
    mkdir -p /data && \
    chown vaultlink:vaultlink /data

COPY --from=builder /usr/src/backend/target/release/sync_server /app/sync_server

VOLUME /data
ENV VAULT_LINK_DEFAULT_HOST=0.0.0.0
EXPOSE 3000/tcp
WORKDIR /data
USER vaultlink

HEALTHCHECK --interval=30s --timeout=5s \
    CMD ["/app/sync_server", "--healthcheck"]

ENTRYPOINT ["/app/sync_server"]
