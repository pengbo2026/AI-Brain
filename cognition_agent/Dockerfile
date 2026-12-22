FROM public.ecr.aws/docker/library/node:24-bookworm-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY contract.mjs server.mjs ./
USER node
CMD ["node","server.mjs"]
