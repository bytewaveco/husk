FROM rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd AS rust-build
RUN apt-get update && apt-get install -y --no-install-recommends cmake && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN rustup target add wasm32-wasip1
COPY strip/ ./strip/
COPY engine/runtime/ ./engine/runtime/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    cargo build --locked --release --target wasm32-wasip1 --manifest-path strip/Cargo.toml \
    && cargo build --locked --release --manifest-path engine/runtime/Cargo.toml

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang-19 lld-19 build-essential ca-certificates curl xz-utils unzip zip \
    && rm -rf /var/lib/apt/lists/* && ln -s /usr/bin/clang-19 /usr/local/bin/clang
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      arm64) a=arm64; sha=db755c912a1de54152ba1cb7bebcc0cf7266356416df4f29e650df3bae96a387;; \
      amd64) a=x86_64; sha=634709a5df3dcea0b6922ad6d48c426cfe92987f1457c4a13e678ab4915cf1ab;; \
      *) exit 1;; \
    esac \
    && curl -fLsS --retry 3 https://github.com/anomalyco/blood/releases/download/v0.0.30/blood-0.0.30-linux-$a.tar.gz -o /tmp/blood.tar.gz \
    && echo "$sha  /tmp/blood.tar.gz" | sha256sum -c - \
    && mkdir /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood && rm /tmp/blood.tar.gz
ENV PATH=/opt/blood/bin:/opt/blood:$PATH
RUN blood --version
WORKDIR /work
COPY package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund \
    && npm install --prefix /tmp/cache --ignore-scripts --no-audit --no-fund @pydantic/monty@1.7.0
COPY --from=rust-build /src/strip/target/wasm32-wasip1/release/husk-strip.wasm /work/husk-strip.wasm
COPY --from=rust-build /src/engine/runtime/target/release/libwasmtime.a /work/libwasmtime.a
ENV HUSK_STRIP_WASM=/work/husk-strip.wasm
ENV HUSK_WASMTIME_LIB=/work/libwasmtime.a
COPY . .
RUN --mount=type=cache,id=husk-downloads,target=/tmp/husk-cache \
    HUSK_CACHE_DIR=/tmp/husk-cache npm run build \
    && npm run check && npm test && npm run laws -- --no-cache \
    && (cd broker && blood test && blood check && blood lint --dead) \
    && (cd engine && blood test && blood check && blood lint --dead) \
    && npm run test:packages
# Use the locked dependency graph for the final runtime. Prune unused Monty
# browser Wasm artifacts, duplicate native binary, source maps, and types.
ARG TARGET=all
RUN case "$TARGET" in all|typescript|javascript|python|cpython) ;; *) exit 1;; esac \
    && mkdir -p /app \
    && if [ "$TARGET" = "all" ] || [ "$TARGET" = "python" ]; then \
         cp package*.json /app/ && cd /app \
         && npm ci --omit=dev --offline --ignore-scripts --no-audit --no-fund \
         && rm -rf node_modules/@pydantic/monty-linux-*-gnu/monty \
                   node_modules/@pydantic/monty/dist/worker \
                   node_modules/@bytecodealliance; \
       fi \
    && mkdir -p /app/node_modules/@bytewaveco \
    && cp -r "/work/dist/$TARGET" /app/node_modules/@bytewaveco/husk \
    && find /app/node_modules \( -name '*.map' -o -name '*.d.ts' \) -delete

FROM scratch AS packages
COPY --from=build /work/dist/*.tgz /

FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c AS runtime
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --no-create-home --shell /usr/sbin/nologin node
COPY --from=build /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY tools/job.mjs ./
USER node
ENTRYPOINT ["timeout","--signal=KILL","10s","node","/app/job.mjs"]
