FROM --platform=$BUILDPLATFORM node:25-slim AS builder

WORKDIR /build

COPY package.json package-lock.json ./
COPY sync-client/package.json ./sync-client/
COPY local-client-cli/package.json ./local-client-cli/
RUN npm ci --workspace sync-client --workspace local-client-cli

COPY sync-client/ ./sync-client/
COPY local-client-cli/ ./local-client-cli/
RUN npm run build -w sync-client -w local-client-cli

FROM node:25-alpine

LABEL org.opencontainers.image.title="VaultLink Local CLI"
LABEL org.opencontainers.image.description="Standalone CLI for VaultLink sync client"
LABEL org.opencontainers.image.source="https://github.com/schmelczer/vault-link"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.authors="andras@schmelczer.dev"

COPY --from=builder /build/local-client-cli/dist/cli.js /app/cli.js
COPY --from=builder /build/local-client-cli/dist/healthcheck.js /app/healthcheck.js

HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=1 \
    CMD ["node", "/app/healthcheck.js"]

WORKDIR /vault

RUN chown node:node /vault
VOLUME ["/vault"]
ENV VAULTLINK_LOCAL_PATH=/vault VAULTLINK_HEALTH=/tmp/vaultlink-health.json
USER node

ENTRYPOINT ["node", "/app/cli.js"]
