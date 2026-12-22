FROM public.ecr.aws/docker/library/postgres:17-bookworm

RUN apt-get update \
    && apt-get install -y --no-install-recommends build-essential ca-certificates postgresql-server-dev-17 \
    && rm -rf /var/lib/apt/lists/*

COPY database/pgvector-v0.8.7.tar.gz /tmp/pgvector-v0.8.7.tar.gz

RUN mkdir -p /tmp/pgvector-src \
    && tar -xzf /tmp/pgvector-v0.8.7.tar.gz -C /tmp/pgvector-src --strip-components=1 \
    && make -C /tmp/pgvector-src \
    && make -C /tmp/pgvector-src install \
    && rm -rf /tmp/pgvector-src /tmp/pgvector-v0.8.7.tar.gz \
    && apt-get purge -y --auto-remove build-essential postgresql-server-dev-17 \
    && rm -rf /var/lib/apt/lists/*
