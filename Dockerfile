FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY db ./db
USER node
EXPOSE 3000
CMD ["node","src/server.js"]
