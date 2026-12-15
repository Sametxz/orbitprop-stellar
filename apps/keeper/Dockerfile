# Keeper image. Build from the repository root:
#   fly deploy . --config apps/keeper/fly.toml --dockerfile apps/keeper/Dockerfile
# It reads config/ and deployments/ from the image; the key comes from the
# ORBIT_KEEPER_SECRET secret, never from the repository.
FROM node:22.18-slim AS build
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml turbo.json tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/sdk/package.json packages/sdk/
COPY apps/keeper/package.json apps/keeper/
RUN pnpm install --frozen-lockfile --filter @orbitprop/keeper...
COPY packages/contracts packages/contracts
COPY packages/sdk packages/sdk
COPY apps/keeper apps/keeper
RUN pnpm --filter @orbitprop/keeper... run build \
 && pnpm deploy --filter @orbitprop/keeper --prod --legacy /out

FROM node:22.18-slim
WORKDIR /app
COPY --from=build /out /app/apps/keeper
COPY config /app/config
COPY deployments /app/deployments
WORKDIR /app/apps/keeper
ENV NODE_ENV=production
USER node
CMD ["node", "dist/src/main.js"]
