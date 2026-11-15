# Alexandria no servidor (ZimaOS / Docker).
#
# Construir a partir da RAIZ do repositório (o servidor usa o código comum de shared/ e as
# telas do leitor de reader/src/renderer):
#   docker build -f server/Dockerfile -t alexandria-server .
#
# De propósito NÃO há "VOLUME" para /config nem /biblioteca: sem uma pasta do Zima ligada, o
# Docker criaria um volume anônimo escondido e o acervo iria parar no disco do sistema sem
# aviso. Sem o VOLUME, o app percebe que a pasta não foi ligada e se recusa a gravar nela.

FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY shared ./shared
COPY scripts/sync-shared.js ./scripts/sync-shared.js
COPY reader/src/renderer ./reader/src/renderer
COPY server ./server
# --ignore-scripts: os únicos pacotes com script de instalação são aceleradores opcionais da
# biblioteca do Telegram (bufferutil, utf-8-validate). Sem binário pronto para a plataforma
# (linux/arm64), o script tentaria compilar e a imagem não tem compilador; os dois já trazem
# uma versão em JavaScript puro, usada quando o binário não existe. sharp, canvas e PDF.js
# vêm com binários prontos, sem script.
RUN node scripts/sync-shared.js server \
 && cd server \
 && npm ci --omit=dev --ignore-scripts \
 && node -e "require('sharp'); require('@napi-rs/canvas'); require('telegram'); require('utf-8-validate'); require('bufferutil'); console.log('bibliotecas ok em', process.arch)" \
 && rm -rf test Dockerfile zimaos

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    ALEXANDRIA_CONFIG=/config \
    ALEXANDRIA_BIBLIOTECA=/biblioteca \
    PORT=8484
WORKDIR /app
# Claude Code: pesquisa os dados das obras com a conta de quem usa (o login é colado na tela de
# Configurações e guardado em /config; nada dele fica na imagem). Fixar uma versão:
#   docker build --build-arg CLAUDE_CODE_VERSION=2.1.300 …
ARG CLAUDE_CODE_VERSION=latest
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force \
 && claude --version
COPY --from=build /src/server ./
RUN mkdir -p /config /biblioteca
EXPOSE 8484
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8484)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
LABEL org.opencontainers.image.title="Alexandria (servidor)" \
      org.opencontainers.image.description="Biblioteca de HQs e livros num HD, com cadastro e leitura pelo navegador." \
      org.opencontainers.image.source="https://github.com/luiscriativo/alexandria" \
      org.opencontainers.image.licenses="MIT"
# Liga como root só para poder assumir o usuário de PUID/PGID (se vierem) antes de gravar qualquer coisa
CMD ["node", "src/main/index.js"]
