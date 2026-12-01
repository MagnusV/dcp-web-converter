FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PORT=3000
ENV WORK_DIR=/tmp/dcp_jobs
ENV MAX_UPLOAD_MB=1500
ENV DCP_THREADS=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    gnupg \
    lsb-release \
    && mkdir -p /etc/apt/keyrings \
    && curl -fsSL https://dcpomatic.com/dcpomatic.gpg | gpg --dearmor -o /etc/apt/keyrings/dcpomatic.gpg \
    && echo "deb [signed-by=/etc/apt/keyrings/dcpomatic.gpg] https://dcpomatic.com/deb/debian bookworm main" > /etc/apt/sources.list.d/dcpomatic.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends dcpomatic2 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY server.js ./
COPY public ./public

RUN mkdir -p /tmp/dcp_jobs

EXPOSE 3000
CMD ["node", "server.js"]