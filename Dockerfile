# Pi Studio, headless (no desktop window). Serves the web UI and the phone app's API.
FROM node:22-bookworm-slim
# Tools Pi's agents commonly use, plus util-linux `script` (for sign-in terminals) and tini.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash git curl ca-certificates ripgrep python3 tini bsdutils procps less \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY main.js server.js ./
COPY renderer ./renderer
COPY studio-ext ./studio-ext
COPY android/dist ./android/dist
ENV PI_STUDIO_DATA=/data/studio \
    PI_CODING_AGENT_DIR=/data/pi-agent \
    PI_STUDIO_WORKSPACE=/workspace \
    PI_STUDIO_PORT=8765 \
    PI_STUDIO_BIND=127.0.0.1 \
    HOME=/data/home
RUN mkdir -p /data /workspace && chown -R node:node /data /workspace
USER node
EXPOSE 8765
ENTRYPOINT ["tini", "--"]
CMD ["sh", "-c", "mkdir -p \"$HOME\" \"$PI_STUDIO_DATA\" \"$PI_CODING_AGENT_DIR\" && exec node server.js"]
