FROM docker.io/library/node:24-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.9.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod --store-dir /tmp/pnpm-store && rm -rf /tmp/pnpm-store /root/.cache
COPY server.mjs ./

USER node
EXPOSE 8080
CMD ["node", "/app/server.mjs"]
