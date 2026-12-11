# UAS server image (IF-007).
#   docker build -t uas .
#   docker run -p 8787:8787 -v uas-home:/home/node/.uas -v "$PWD":/work uas
# The container serves the API + dashboard in multi-user mode for the
# project mounted at /work. Admin bootstrap: docker exec -it <id> node /app/dist/src/control/cli/main.js admin init
FROM node:22-slim AS build
# better-sqlite3 compiles from source where no prebuilt binary exists (e.g. linux arm64).
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json package-lock.json ./
COPY dashboard/package.json dashboard/
RUN npm ci
COPY . .
RUN npm run compile && npm run dashboard:build && npm prune --omit=dev

FROM node:22-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /src/package.json ./
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY --from=build /src/dashboard/dist ./dashboard/dist
ENV UAS_HOME_DIR=/home/node/.uas NODE_ENV=production
RUN mkdir -p /home/node/.uas /work && chown node:node /home/node/.uas /work
USER node
WORKDIR /work
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["node", "/app/dist/src/control/cli/main.js"]
CMD ["serve", "--server", "--host", "0.0.0.0"]
