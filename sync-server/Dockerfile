FROM rust:1.100.1-slim-trixie AS builder

WORKDIR /usr/src/backend

COPY Cargo.toml Cargo.lock rust-toolchain.toml build.rs ./
COPY src/ src/

RUN cargo build --locked --release

FROM debian:trixie-slim

LABEL org.opencontainers.image.authors="andras@schmelczer.dev"

RUN apt update && \
    apt install -y \
    curl \
    ca-certificates && \
    apt clean && \
    rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/src/backend/target/release/sync_server /app/sync_server

VOLUME /data
ENV VAULT_LINK_DEFAULT_HOST=0.0.0.0
EXPOSE 3000/tcp
WORKDIR /data

HEALTHCHECK --interval=30s --timeout=5s \
    CMD curl -f http://localhost:3000/vaults/fake/config || exit 1

CMD ["/app/sync_server"]
