FROM node:20-slim

# Install ffmpeg (includes ffprobe) — required for the transcoding pipeline
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

# Render sets PORT automatically; index.js falls back to 10000 if unset
EXPOSE 10000

CMD ["node", "index.js"]