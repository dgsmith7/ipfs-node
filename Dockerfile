FROM node:22-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY container-entrypoint.sh /usr/local/bin/pinning-entrypoint

RUN addgroup -S app && adduser -S app -G app \
    && mkdir /app-lock && chown app:app /app-lock \
    && chmod 755 /usr/local/bin/pinning-entrypoint
USER app

EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/pinning-entrypoint"]
CMD ["node", "src/server.js"]
