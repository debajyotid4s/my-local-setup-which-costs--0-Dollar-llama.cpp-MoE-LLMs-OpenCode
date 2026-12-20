# syntax=docker/dockerfile:1
#
# llama.cpp server image (OpenCode itself runs on the host and talks to it over
# http://127.0.0.1:8080/v1). Pinned to a llama.cpp release with Qwen4 support
# (PR #33626, b12969+) including SM70 Flash-Attention for Q4_0/Q8_0 KV.
#
# Build (pick your GPU arch):
#   docker build --build-arg CMAKE_CUDA_ARCHITECTURES=70 -t local-llm-opencode:latest .
#
# Run (requires NVIDIA Container Toolkit). Qwen4-35B-A3B UD-IQ4_XS is the default CMD:
#   docker run -d --name llm-server --gpus all -p 127.0.0.1:8080:8080 \
#     -v ~/models/qwen4:/models/qwen4:ro \
#     -v ~/.cache/llama-slots:/llama-slots \
#     local-llm-opencode:latest
#
# The server listens on 0.0.0.0 inside the container; the -p 127.0.0.1:... mapping is what keeps it
# local-only on the host. Do not publish it on 0.0.0.0: llama-server has no auth by default.
#
# Lanes (ADR-025): two slots on one --kv-unified pool of 256K + 128K, each slot capped at 256K.
# Slot 0 = main OpenCode session; the adaptive-reasoning plugin pins subagents/titles to slot 1.
# Slot saves go to /llama-slots (POST /slots/0?action=save|restore {"filename":"main.slot"}).
#
# Thinking is on by default (same as `wakeupdas up`). For
# non-thinking, append: --reasoning off --chat-template-kwargs '{"enable_thinking":false}'
# and the non-thinking sampling values (--temp 0.7 --top-p 0.8 --presence-penalty 1.5).
#
# The model is mounted from the host so the image stays small.
# Download it first: wakeupdas download
#
# K/V quant pairs must exist in the build: the build stage pins
# -DGGML_CUDA_FA_QUANTS="q4_0-q4_0;q8_0-q8_0" (the launcher's default K/V is q4_0).

ARG BASE=nvidia/cuda:12.9.0-devel-ubuntu24.04
ARG RUNTIME=nvidia/cuda:12.9.0-runtime-ubuntu24.04
# llama.cpp release tag. Pinned to the build the host launcher is benchmarked on (b13005, 0a069810e):
# it has Qwen4 + SM70 FA for Q4_0/Q8_0 KV and the lane flags (--kv-unified-per-slot,
# --no-cache-idle-slots) the CMD below uses. Older tags lack some of them and fail at startup.
ARG LLAMA_REF=b13005
ARG CMAKE_CUDA_ARCHITECTURES=70

# ── Build stage ──────────────────────────────────────────────────────────────
FROM ${BASE} AS build

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential cmake git curl wget pkg-config \
      python3 python3-pip pciutils \
    && rm -rf /var/lib/apt/lists/*

# Build llama.cpp for the specified CUDA architecture, pinned to LLAMA_REF
RUN git clone --depth 1 --single-branch --branch ${LLAMA_REF} https://github.com/ggml-org/llama.cpp /llama.cpp
RUN cd /llama.cpp && \
    cmake -S . -B build \
      -DGGML_CUDA=ON \
      -DCMAKE_CUDA_ARCHITECTURES=${CMAKE_CUDA_ARCHITECTURES} \
      -DGGML_CUDA_FORCE_MMQ=ON \
      -DGGML_CUDA_FA_QUANTS="q4_0-q4_0;q8_0-q8_0" \
      -DCMAKE_BUILD_TYPE=Release && \
    cmake --build build -j$(nproc) --target llama-server && \
    cp build/bin/llama-server /usr/local/bin/llama-server

# ── Runtime stage ────────────────────────────────────────────────────────────
FROM ${RUNTIME}

LABEL org.opencontainers.image.description="Local LLM server with llama.cpp + OpenCode"

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
      curl wget \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /usr/local/bin/llama-server /usr/local/bin/llama-server

# Model directory (mounted from host at runtime)
# Qwen4-35B-A3B: ~/models/qwen4/ (both GGUF shards)
RUN mkdir -p /models/qwen4

# Slot save directory (mount the host's ~/.cache/llama-slots to share saves with the host launcher)
RUN mkdir -p /llama-slots
VOLUME ["/llama-slots"]

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=600s --retries=3 \
  CMD curl -sf http://127.0.0.1:8080/health || exit 1

ENTRYPOINT ["/usr/local/bin/llama-server"]

# Default: mirrors `wakeupdas up` defaults (ADR-024/025): 256K main lane + 128K side
# lane, NCMOE 22, ubatch 1024 (2048 OOMs on 16 GB). Append flags after the image name to override.
# Host thread defaults are used instead of LLM_THREADS. --reasoning-budget is only the fallback for
# requests the adaptive-reasoning plugin never rewrites (ADR-023).
CMD ["-m", "/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", "--alias", "qwen4-35b-a3b-ud-iq4-xs", \
     "-ngl", "auto", "--n-cpu-moe", "22", "-fit", "off", \
     "-c", "393216", "-np", "2", "--kv-unified", "--no-cache-idle-slots", "--kv-unified-per-slot", "262144", \
     "-fa", "on", "-ctk", "q4_0", "-ctv", "q4_0", "-b", "2048", "-ub", "1024", \
     "--moe-cache-mib", "512", "--cache-ram", "1536", "--slot-save-path", "/llama-slots", \
     "--jinja", "--reasoning", "on", "--reasoning-budget", "2048", \
     "--reasoning-budget-message", "Reasoning budget reached. Stop analysing and act: answer, or make the next tool call.", \
     "--no-context-shift", "--timeout", "0", "--lazy-mode", "on", "-ot", "per_layer_token_embd=CPU", \
     "--temp", "1.0", "--top-p", "0.95", "--top-k", "20", "--min-p", "0.0", "--presence-penalty", "0", \
     "--host", "0.0.0.0", "--port", "8080"]
