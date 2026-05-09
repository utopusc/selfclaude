FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV HOME=/root

# X stack + Chromium + Chrome runtime deps + tools used by later phases
RUN apt-get update && apt-get install -y --no-install-recommends \
      xvfb \
      x11vnc \
      fluxbox \
      wmctrl \
      xdotool \
      x11-utils \
      maim \
      chromium \
      fonts-liberation \
      libnss3 \
      libxss1 \
      libasound2 \
      libgbm1 \
      build-essential \
      ca-certificates \
      python3 \
      sqlite3 \
      dumb-init \
      curl \
 && ln -sf /usr/bin/chromium /usr/bin/chromium-browser \
 && rm -rf /var/lib/apt/lists/*

# /data is reserved for SQLite and other runtime state added in Phase 3+
RUN mkdir -p /data /app /ui

WORKDIR /app

# Node deps (package.json + package-lock.json arrive in Plan 01-02; the COPY/RUN
# block here is intentionally tolerant: COPY ./package*.json supports zero or more
# matches so this Dockerfile is buildable on its own as a sanity check, but the
# real install happens once Plan 01-02 lands package.json).
COPY package*.json ./
RUN if [ -f package.json ]; then npm ci --omit=dev || npm install --omit=dev; fi

# Application source + static UI + entrypoint
COPY src ./src
COPY ui /ui
COPY entrypoint.sh /app/entrypoint.sh
RUN chmod +x /app/entrypoint.sh

EXPOSE 8080 8090

ENTRYPOINT ["/usr/bin/dumb-init", "--", "/app/entrypoint.sh"]
