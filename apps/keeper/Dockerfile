# Keeper image. Build from the repository root:
#   fly deploy . --config apps/keeper/fly.toml --dockerfile apps/keeper/Dockerfile
# It reads config/ and deployments/ from the image; the key comes from the
# ORDEAL_KEEPER_SECRET secret, never from the repository. The Node image is
# named by its content (digest), so it changes only with this file: take a
# newer one when Node 22 gets a security release.
FROM node:22.24.0-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/sdk/package.json packages/sdk/
COPY apps/keeper/package.json apps/keeper/
RUN pnpm install --frozen-lockfile --filter @ordealprop/keeper...
COPY packages/contracts packages/contracts
COPY packages/sdk packages/sdk
COPY apps/keeper apps/keeper
RUN pnpm --filter @ordealprop/keeper... run build \
 && pnpm deploy --filter @ordealprop/keeper --prod --legacy /out

FROM node:22.24.0-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /app
COPY --from=build /out /app/apps/keeper
COPY config /app/config
COPY deployments /app/deployments
WORKDIR /app/apps/keeper
ENV NODE_ENV=production
USER node
CMD ["node", "dist/src/main.js"]
