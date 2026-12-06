FROM node:22-alpine
ARG INSTALL_PG=false
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && if [ "$INSTALL_PG" = "true" ]; then npm install --no-save pg; fi
COPY . .
ENV PORT=8080
EXPOSE 8080
CMD ["node", "portable/server.js"]
