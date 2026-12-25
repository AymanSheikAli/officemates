# syntax=docker/dockerfile:1
#
# The office as an image. docker/docker-compose.yml runs it behind Caddy, which takes care of HTTPS.
# To run it behind a proxy of your own, build it from the repository root and tell it the address people use:
#   docker build -f docker/Dockerfile -t officemates-hub .
#   docker run -d --name officemates -p 127.0.0.1:7777:7777 -v officemates-data:/data officemates-hub \
#     hub --host 0.0.0.0 --data-dir /data --public-url https://office.example.com
# It does not start without an https address, because others could read along.
# The first run prints a sign-in link: docker logs officemates
# Commands of the office run in the container: docker exec officemates officemates hub login-link

# ---- build: bundle the CLI (hub included) and the web UI ----
FROM node:24-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN node scripts/build.mjs

# ---- runtime: Node and the bundle, nothing else (no node_modules) ----
FROM node:24-alpine
ENV NODE_ENV=production \
    OFFICEMATES_HUB_DATA=/data
WORKDIR /app
COPY --from=build /src/package.json /src/LICENSE ./
COPY --from=build /src/dist ./dist
# `officemates` on PATH for the commands of the office; /data owned by the unprivileged user the hub runs as. A new
# named volume takes this ownership; a bind mount needs a host directory writable by uid 1000.
RUN ln -s /app/dist/cli.mjs /usr/local/bin/officemates \
 && mkdir -p /data \
 && chown node:node /data \
 && chmod 700 /data
USER node
VOLUME ["/data"]
EXPOSE 7777
# busybox wget ships with alpine. Keep the port in step if the command passes --port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:7777/healthz || exit 1
ENTRYPOINT ["node", "/app/dist/cli.mjs"]
CMD ["hub", "--host", "0.0.0.0", "--data-dir", "/data"]
