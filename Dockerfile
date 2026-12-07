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
#     local-llm-opencode:latest
#
# Thinking is on by default (same as scripts/qwen4-35b-a3b/llm-up.sh). For
# non-thinking, append: --reasoning off --chat-template-kwargs '{"enable_thinking":false}'
# and the non-thinking sampling values (--temp 0.7 --top-p 0.8 --presence-penalty 1.5).
#
# The model is mounted from the host so the image stays small.
# Download it first: scripts/03-download-model.sh
#
# K/V quant pairs must exist in the build: the build stage pins
# -DGGML_CUDA_FA_QUANTS="q4_0-q4_0;q8_0-q8_0" (the launcher's default K/V is q4_0).

ARG BASE=nvidia/cuda:12.9.0-devel-ubuntu24.04
ARG RUNTIME=nvidia/cuda:12.9.0-runtime-ubuntu24.04
# llama.cpp release tag. Qwen4 support starts at b12969 (PR #33626);
# b12973 is a known-good tag with Qwen4 + SM70 FA for Q4_0/Q8_0 KV.
ARG LLAMA_REF=b12973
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

# Prompt cache directory (mounted from host for warm-start persistence)
RUN mkdir -p /llama-cache
VOLUME ["/llama-cache"]

EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/llama-server"]

# Default: Qwen4-35B-A3B (UD-IQ4_XS) at 512K, matched to
# scripts/qwen4-35b-a3b/llm-up.sh. Append flags after the image name to
# override anything. Host thread defaults are used instead of LLM_THREADS.
# Warm-start flags: --timeout 0 disables idle KV cache eviction.
# For prompt-cache persistence, mount /llama-cache and add:
#   --prompt-cache /llama-cache/qwen4-35b-a3b-kvcache.bin --prompt-cache-all
CMD ["-m", "/models/qwen4/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf", "--alias", "qwen4-35b-a3b-ud-iq4-xs", "-ngl", "auto", "--n-cpu-moe", "24", "-fit", "off", "-c", "524288", "-np", "1", "-fa", "on", "-ctk", "q4_0", "-ctv", "q4_0", "-b", "2048", "-ub", "512", "--moe-cache-mib", "512", "--cache-ram", "1536", "--jinja", "--reasoning", "on", "--reasoning-budget", "2048", "--reasoning-budget-message", "Reasoning budget reached. Stop analysing and act: answer, or make the next tool call.", "--no-context-shift", "--timeout", "0", "--lazy-mode", "on", "-ot", "per_layer_token_embd=CPU", "--temp", "1.0", "--top-p", "0.95", "--top-k", "20", "--min-p", "0.0", "--host", "127.0.0.1", "--port", "8080"]
