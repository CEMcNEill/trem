FROM node:24-slim
WORKDIR /app
COPY worker.js server.mjs ./
ENV DATA_DIR=/data PORT=8787 NODE_ENV=production
VOLUME /data
EXPOSE 8787
USER node
CMD ["node", "server.mjs"]
