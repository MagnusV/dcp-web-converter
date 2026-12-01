FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PORT=3000
ENV WORK_DIR=/tmp/dcp_jobs
ENV MAX_UPLOAD_MB=1500
ENV DCP_THREADS=2

# Paigalda ffmpeg ja dcpomatic2 tööriistad (kui dcpomatic2 on ametlikus repos saadaval)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    gnupg \
    && (apt-get install -y --no-install-recommends dcpomatic2 || true) \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY public ./public

RUN mkdir -p /tmp/dcp_jobs

EXPOSE 3000
CMD ["node", "server.js"]