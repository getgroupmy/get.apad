FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY db ./db
# The API serves its OpenAPI description from this file (GET /v1/openapi.json) and reads it at start-up.
COPY docs/openapi.json ./docs/openapi.json
# Preflight and the data check (npm run preflight, npm run verify) run inside this image too.
COPY scripts ./scripts
USER node
EXPOSE 3000
CMD ["node","src/server.js"]
