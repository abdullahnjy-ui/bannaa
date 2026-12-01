# Bannaa platform server (web app + AI Model Manager + Model Router + Build Engine)
FROM node:22-alpine
WORKDIR /app
COPY server ./server
COPY web ./web
WORKDIR /app/server
ENV NODE_ENV=production \
    PORT=8080 \
    BANNAA_DATA=/data \
    BANNAA_WEB=/app/web \
    BANNAA_MODELS=/app/server/config/models.json
# /data must belong to the "node" user, or the platform cannot write its database and files.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
EXPOSE 8080
USER node
CMD ["node", "src/index.js"]
