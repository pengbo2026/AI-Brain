FROM public.ecr.aws/docker/library/node:24-bookworm-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

COPY --chown=node:node *.mjs ./
COPY --chown=node:node scripts/ensure-embedding-model.mjs ./scripts/ensure-embedding-model.mjs
COPY --chown=node:node public ./public
COPY --chown=node:node cognition_agent/contract.mjs ./cognition_agent/contract.mjs

ENV NODE_ENV=production
EXPOSE 4173

HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:4173/api/health').then(r=>r.json()).then(j=>process.exit(j.database==='ready'&&j.embedding.status==='ready'&&j.analysis_agent.status==='ready'?0:1)).catch(()=>process.exit(1))"

USER node
CMD ["node", "server.mjs"]
