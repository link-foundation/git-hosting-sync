FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git git-lfs openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/* && git lfs install --system
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir -p /app/data && chown node:node /app/data
COPY js/src/*.js ./js/src/
USER node
ENV SYNC_BIND=0.0.0.0
EXPOSE 8080
ENTRYPOINT ["node","js/src/cli.js"]
CMD ["--help"]
