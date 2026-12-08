FROM rust:1.100.1-slim-trixie AS builder

WORKDIR /usr/src/backend

COPY Cargo.toml Cargo.lock rust-toolchain.toml build.rs ./
COPY src/ src/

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
