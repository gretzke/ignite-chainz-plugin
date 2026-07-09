FROM node:22-slim AS build

WORKDIR /build

COPY package*.json ./
RUN npm ci

COPY index.cjs ./
RUN npm run build

FROM node:22-slim

WORKDIR /plugin

COPY --from=build /build/dist/index.js /plugin/index.js

# The container is kept idle; Ignite execs `node /plugin/index.js <op>`.
CMD ["sleep", "infinity"]
