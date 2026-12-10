FROM node:22-alpine
ARG INSTALL_PG=false
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev && if [ "$INSTALL_PG" = "true" ]; then npm install --no-save pg; fi && chown -R node:node /app
COPY --chown=node:node . .
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "portable/server.js"]
