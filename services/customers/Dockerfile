# Build from the repository root:  docker build -f services/customers/Dockerfile .
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY services/customers/package.json services/customers/
RUN npm ci --workspace packages/shared --workspace services/customers --include-workspace-root
COPY packages/shared packages/shared
COPY services/customers services/customers
RUN npm run build -w packages/shared && npm run build -w services/customers \
  && npm prune --omit=dev --workspace packages/shared --workspace services/customers

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages/shared/package.json packages/shared/
COPY --from=build /app/packages/shared/dist packages/shared/dist
COPY --from=build /app/services/customers/package.json services/customers/
COPY --from=build /app/services/customers/dist services/customers/dist
# The official school directory the dashboard ships: the CRM names schools as Settings → Schools does (PR 7b).
COPY services/api/data/official-schools.json services/customers/data/official-schools.json
USER node
CMD ["node", "services/customers/dist/job.js"]
