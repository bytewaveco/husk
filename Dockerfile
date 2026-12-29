FROM rust:1.99.1-slim-bookworm@sha256:f2c004e3d2d8b547e8cf7ffbc29205385f4e71d23e53e4e383065db5e9f822cd AS strip
WORKDIR /strip
RUN rustup target add wasm32-wasip1
COPY strip/ ./
RUN cargo build --locked --release --target wasm32-wasip1

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
RUN apt-get update && apt-get install -y --no-install-recommends clang-16 build-essential ca-certificates curl xz-utils unzip zip && ln -s /usr/bin/clang-16 /usr/local/bin/clang
ARG TARGETARCH
RUN case "$TARGETARCH" in arm64) a=arm64; sha=d91624e00ac7560d213b17b6e0e44bd147710971a15a4fbd6985bf6efb506d7e;; amd64) a=x86_64; sha=22bc7b4896607dfc0d69dab91db54416b94367b81646e77d12054f682866ec9a;; *) exit 1;; esac && curl -fLsS --retry 3 https://github.com/anomalyco/blood/releases/download/v0.0.23/blood-0.0.23-linux-$a.tar.gz -o /tmp/blood.tar.gz && echo "$sha  /tmp/blood.tar.gz"|sha256sum -c - && mkdir /opt/blood && tar -xzf /tmp/blood.tar.gz -C /opt/blood && ls /opt/blood
ENV PATH=/opt/blood/bin:/opt/blood:$PATH
RUN blood --version
WORKDIR /work
COPY package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund && npm install --prefix /tmp/cache --ignore-scripts --no-audit --no-fund @pydantic/monty@1.7.0
COPY --from=strip /strip/target/wasm32-wasip1/release/husk-strip.wasm /work/husk-strip.wasm
ENV HUSK_STRIP_WASM=/work/husk-strip.wasm
COPY . .
RUN npm run build && npm run check && npm test && npm run laws -- --no-cache \
    && (cd broker && blood test && blood check && blood lint --dead) \
    && (cd engine && blood test && blood check && blood lint --dead) \
    && npm run test:packages
# Use the locked dependency graph for the final runtime. The temporary
# registry metadata above is only used by the offline archive tests.
RUN mkdir /app && cp package*.json /app/ && cd /app \
    && npm ci --omit=dev --offline --ignore-scripts --no-audit --no-fund \
    && cp -r /work/dist/all node_modules/husk \
    && rm node_modules/@pydantic/monty-linux-*-gnu/monty

FROM scratch AS packages
COPY --from=build /work/dist/*.tgz /

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS runtime
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY tools/job.mjs ./
USER node
ENTRYPOINT ["timeout","--signal=KILL","10s","node","/app/job.mjs"]
