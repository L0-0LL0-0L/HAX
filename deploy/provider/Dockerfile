FROM node:24-bookworm-slim
WORKDIR /app/deploy/provider
COPY sdk/hax-agent-sdk-0.7.0.tgz /app/sdk/hax-agent-sdk-0.7.0.tgz
COPY deploy/provider/package.json deploy/provider/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY deploy/provider/runtime.mjs deploy/provider/server.mjs ./
ENV NODE_ENV=production HAX_DATA_DIR=/data
EXPOSE 8080
CMD ["node", "server.mjs"]
