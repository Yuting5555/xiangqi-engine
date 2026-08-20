# 象棋复盘引擎服务 · 微信云托管镜像
# 多阶段：先编 Pikafish，再塞进精简 node 运行层。

# ---------- 阶段1：编译 Pikafish ----------
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    g++ make git ca-certificates wget && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth 1 https://github.com/official-pikafish/Pikafish.git .
WORKDIR /src/src
# 云托管为 x86_64；用 avx2 版（绝大多数机型支持）。若报非法指令，改 ARCH=x86-64-sse41-popcnt
RUN make -j"$(nproc)" build ARCH=x86-64-sse41-popcnt && make net && \
    cp pikafish /out-pikafish && cp pikafish.nnue /out-pikafish.nnue 2>/dev/null || \
    (cp pikafish /out-pikafish && cp *.nnue /out-pikafish.nnue)

# ---------- 阶段2：运行层 ----------
FROM node:20-bookworm-slim
WORKDIR /app
COPY package.json ./
# 无三方依赖，仅用 node 内置模块；保留 npm ci 以便将来加依赖
RUN npm ci --omit=dev 2>/dev/null || true
COPY server.js ./
COPY --from=build /out-pikafish /app/pikafish
COPY --from=build /out-pikafish.nnue /app/pikafish.nnue
RUN chmod +x /app/pikafish
ENV PORT=80 ENGINE_THREADS=2 ENGINE_HASH_MB=128
EXPOSE 80
CMD ["node", "server.js"]
