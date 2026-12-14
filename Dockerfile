# Small production image: only runtime dependencies, runs as a non-root user.
FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
ENV NODE_ENV=production
EXPOSE 3000
USER node
CMD ["node", "src/server.js"]
