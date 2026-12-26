# Dockerfile — CMNexo WA Bridge v2.0 (Baileys v7 — Sin Chromium)
# Consumo mínimo en Railway: ~45MB RAM, < 1MB disco por sesión, build en ~15s
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    tini \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=384 --expose-gc"

WORKDIR /app

# 1. Instalar dependencias de producción
COPY package.json ./
RUN npm install --omit=dev

# 2. Copiar código fuente
COPY . .

EXPOSE 3000

# tini como PID 1 para manejo limpio de señales SIGTERM/SIGINT en Railway
ENTRYPOINT ["tini", "--"]
CMD ["node", "--max-old-space-size=384", "--expose-gc", "wa_bridge.js"]
