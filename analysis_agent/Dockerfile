FROM public.ecr.aws/docker/library/python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ANALYSIS_AGENT_PORT=4177

RUN useradd --system --uid 10001 --create-home agent

WORKDIR /app
COPY --chown=agent:agent server.py ./server.py
COPY --chown=agent:agent test_server.py ./test_server.py

USER agent
EXPOSE 4177

CMD ["python", "server.py"]
