# Scale PPC as one Node container: app/dist, the api/ functions and crons.json's jobs, served by
# server/standalone.js. Coolify builds this file; set VERCEL_ENV=production there for the live site.

FROM node:22-bookworm-slim AS app
WORKDIR /src/app
ARG VERCEL_ENV=development
COPY app/build.mjs ./
COPY app/src ./src
RUN VERCEL_ENV="$VERCEL_ENV" node build.mjs

FROM node:22-bookworm-slim
WORKDIR /srv
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY vercel.json crons.json ./
COPY api ./api
COPY server ./server
COPY --from=app /src/app/dist ./app/dist
ARG VERCEL_ENV=development
ENV VERCEL_ENV=$VERCEL_ENV PORT=3000
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/standalone.js"]
