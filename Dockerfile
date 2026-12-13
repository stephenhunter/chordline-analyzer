# Flat Render service. Build from the folder produced by
# `node scripts/pack-analyzer.mjs`.
FROM node:22-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ffmpeg python3 python3-pip ca-certificates curl \
    build-essential pkg-config \
    libcairo2-dev libpango1.0-dev libjpeg62-turbo-dev libgif-dev librsvg2-dev \
  && python3 -m pip install --break-system-packages -U yt-dlp bgutil-ytdlp-pot-provider \
  && mkdir -p /tmp/bgutil-src \
  && curl -fsSL "https://github.com/Brainicism/bgutil-ytdlp-pot-provider/archive/refs/tags/2.0.2.tar.gz" \
    | tar -xz -C /tmp/bgutil-src --strip-components=1 \
  && cd /tmp/bgutil-src/server \
  && npm ci \
  && npx tsc \
  && npm prune --omit=dev \
  && mkdir -p /opt/bgutil/server \
  && mv /tmp/bgutil-src/server/build /tmp/bgutil-src/server/node_modules /tmp/bgutil-src/server/package.json /opt/bgutil/server/ \
  && rm -rf /tmp/bgutil-src /root/.npm \
  && apt-get purge -y build-essential pkg-config libcairo2-dev libpango1.0-dev libjpeg62-turbo-dev libgif-dev librsvg2-dev \
  && apt-get autoremove -y \
  && apt-get install -y --no-install-recommends libcairo2 libpango-1.0-0 libpangocairo-1.0-0 libjpeg62-turbo libgif7 librsvg2-2 \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

# Node solves YouTube's n-challenge. Deno is yt-dlp's default runtime and is not installed here.
RUN python3 -m pip install --break-system-packages -U yt-dlp-ejs \
  && rm -rf /root/.cache/pip

WORKDIR /app
COPY server.mjs package.json entrypoint.sh /app/

# Render and an optional Hugging Face Space both drop root. The node image
# already has uid 1000 as `node`; rename it so the app, yt-dlp, and bgutil can write.
RUN if id node >/dev/null 2>&1; then \
      usermod -l user -d /home/user -m node && groupmod -n user node; \
    else \
      groupadd --gid 1000 user && useradd --uid 1000 --gid 1000 --create-home --home-dir /home/user user; \
    fi \
 && mkdir -p /data /home/user \
 && chmod 755 /app/entrypoint.sh \
 && chown -R user:user /app /opt/bgutil /data /home/user

# Render sets PORT (usually 10000). PORT=7860 still works for a Hugging Face Space.
# The free Render disk is ephemeral, so the chart cache lives in /tmp and may vanish.
ENV HOME=/home/user \
    PORT=10000 \
    ANALYZER_CACHE=/tmp/chordline.sqlite \
    ALLOWED_ORIGINS=* \
    MAX_DURATION_SEC=900 \
    RATE_LIMIT_MAX=8 \
    RATE_LIMIT_WINDOW_MS=600000

USER user
EXPOSE 10000
CMD ["/app/entrypoint.sh"]
