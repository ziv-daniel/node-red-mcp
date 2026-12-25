# syntax=docker/dockerfile:1.7

#
# Node-RED MCP Server - Multi-stage Docker build
# 2025 Security & Performance Optimized
#

ARG NODE_VERSION=22.23.4
ARG YARN_VERSION=4.9.4
ARG ALPINE_VERSION=3.23

# ============================================================================
# Stage 1: Base image with security updates
# ============================================================================
FROM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS base

# Install security updates and essential packages
RUN apk update && apk upgrade && \
    apk add --no-cache \
        dumb-init \
        curl \
        ca-certificates \
        tzdata && \
    rm -rf /var/cache/apk/*

# Create non-root user for security
RUN addgroup -g 1001 -S mcpserver && \
    adduser -S mcpserver -u 1001 -G mcpserver -h /app -s /bin/sh

# Set working directory
WORKDIR /app

# Change ownership to non-root user
RUN chown -R mcpserver:mcpserver /app

# ============================================================================
# Stage 2: Dependencies of the development image
# ============================================================================
FROM base AS dependencies

# Switch to non-root user
USER mcpserver

# Copy package management files + local Yarn binary (avoids corepack/ESM issues with Node 22)
COPY --chown=mcpserver:mcpserver package.json yarn.lock .yarnrc.yml ./
COPY --chown=mcpserver:mcpserver .yarn/releases/ ./.yarn/releases/

# Install dependencies using local Yarn binary
ENV YARN_CACHE_FOLDER=/tmp/yarn-cache
RUN node .yarn/releases/yarn-stable-temp.cjs install --immutable --network-timeout 300000 && \
    node .yarn/releases/yarn-stable-temp.cjs cache clean && \
    rm -rf /tmp/yarn-cache

# ============================================================================
# Stage 3: Build stage
#
# Runs on the platform of the build machine, also for an image of another
# platform: Node.js crashes now and then under QEMU emulation. This works because
# the production packages are JavaScript only. A production package with native
# code would have to be installed for the target platform instead.
# ============================================================================
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine${ALPINE_VERSION} AS builder

WORKDIR /app

COPY package.json yarn.lock .yarnrc.yml ./
COPY .yarn/releases/ ./.yarn/releases/
RUN node .yarn/releases/yarn-stable-temp.cjs install --immutable --network-timeout 300000

# Copy source code
COPY . .

# Build the application
RUN node .yarn/releases/yarn-stable-temp.cjs build:prod

# Remove development dependencies to reduce size
RUN node .yarn/releases/yarn-stable-temp.cjs workspaces focus --production && \
    node .yarn/releases/yarn-stable-temp.cjs cache clean

# ============================================================================
# Stage 4: Development image
#
# Declared before `production` on purpose: an untargeted `docker build` uses
# the *last* stage in the file, so `production` must stay at the bottom to
# keep it the default. Build this one explicitly with `--target development`.
# ============================================================================
FROM dependencies AS development

# Install development tools (must run as root)
USER root
RUN apk add --no-cache \
        git \
        openssh-client && \
    rm -rf /var/cache/apk/*
USER mcpserver

# Copy source code
COPY --chown=mcpserver:mcpserver . .

# Set development environment
ENV NODE_ENV=development
ENV LOG_LEVEL=debug
ENV MCP_TRANSPORT=both
ENV HTTP_ENABLED=true

# Expose additional ports for development
EXPOSE 3000 9229

# Development command with hot reload
CMD ["node", ".yarn/releases/yarn-stable-temp.cjs", "dev"]

# ============================================================================
# Stage 5: Production image (default target)
# ============================================================================
FROM base AS production

# Build-time metadata for the /version endpoint (src/server/express-app.ts).
# Left unset, the endpoint reports 'unknown' — expected for any build that
# doesn't pass these (e.g. a plain `docker build` with no --build-arg).
ARG GIT_SHA=unknown
ARG BUILD_TIME=unknown
ENV GIT_SHA=${GIT_SHA}
ENV BUILD_TIME=${BUILD_TIME}

# Install production runtime dependencies only
RUN apk add --no-cache \
        tini && \
    rm -rf /var/cache/apk/*

# Set production environment
ENV NODE_ENV=production
ENV MCP_TRANSPORT=stdio
ENV HTTP_ENABLED=false
ENV PORT=3000

# Health check configuration
ENV HEALTH_CHECK_INTERVAL=30000
ENV HEALTH_CHECK_TIMEOUT=5000

# Switch to non-root user
USER mcpserver

# Copy production dependencies
COPY --from=builder --chown=mcpserver:mcpserver /app/node_modules ./node_modules

# Copy built application from builder stage
COPY --from=builder --chown=mcpserver:mcpserver /app/dist ./dist
COPY --from=builder --chown=mcpserver:mcpserver /app/package.json /app/LICENSE ./

# Copy configuration files
COPY --chown=mcpserver:mcpserver docker/docker-entrypoint.sh /usr/local/bin/
COPY --chown=mcpserver:mcpserver flows/ ./flows/

# Make entrypoint executable
# /app/data holds the saved Claude.ai sign-ins; mount it as a volume to keep
# them across redeploys
USER root
RUN chmod +x /usr/local/bin/docker-entrypoint.sh && \
    mkdir -p /app/data && chown mcpserver:mcpserver /app/data
USER mcpserver

# Health check
#
# Only probe HTTP when HTTP is actually being served. This stage defaults to
# MCP_TRANSPORT=stdio, which never calls listen(), so an unconditional curl
# would mark every default-configured container unhealthy forever. The
# condition mirrors docker-entrypoint.sh so the two cannot drift.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD sh -c '[ "$HTTP_ENABLED" = "true" ] || [ "$MCP_TRANSPORT" = "http" ] || [ "$MCP_TRANSPORT" = "both" ] || exit 0; curl -f http://localhost:${PORT}/health'

# Expose port
EXPOSE ${PORT}

# Security: Run as non-root user
USER mcpserver

# Use tini as init system for proper signal handling
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]

# Default command
CMD ["node", "dist/index.mjs"]

# ============================================================================
# Labels for metadata (OCI compliant)
# ============================================================================
LABEL org.opencontainers.image.title="MCP Node-RED Server"
LABEL org.opencontainers.image.description="Model Context Protocol server for Node-RED integration"
LABEL org.opencontainers.image.vendor="MCP Node-RED Server"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.version="1.0.0"
LABEL org.opencontainers.image.source="https://github.com/your-org/nodered-mcp"
LABEL org.opencontainers.image.documentation="https://github.com/your-org/nodered-mcp#readme"

# Security and maintenance labels
LABEL maintainer="your-email@example.com"
LABEL security.contact="security@example.com"
LABEL org.opencontainers.image.created="2024-12-17"
LABEL org.opencontainers.image.revision="main"
