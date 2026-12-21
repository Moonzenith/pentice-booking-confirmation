FROM node:26-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && mkdir -p data && chown node:node data
COPY backend ./backend
COPY frontend ./frontend
USER node
CMD ["npm", "start"]
