FROM node:22-alpine

WORKDIR /app

# 零第三方依赖，仅拷贝运行所需目录与文件
COPY package.json ./
COPY server ./server
COPY public ./public
COPY arcana ./arcana

# 确保运行时存档目录对非 root 用户可写
RUN mkdir -p /app/data && chown -R node:node /app/data

USER node

# Cloud Run 会注入 PORT=8080；容器内显式监听 0.0.0.0
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080

EXPOSE 8080

CMD ["node", "server/server.js"]
