FROM python:3.12-slim

WORKDIR /app
COPY server.py index.html app.css app.js ./

ENV PYTHONUNBUFFERED=1 \
    CONSUL_UI_HOST=0.0.0.0 \
    CONSUL_UI_PORT=8765 \
    CONSUL_UI_DEFAULT_URL=http://127.0.0.1:8500 \
    CONSUL_UI_DATA_DIR=/app/data

RUN mkdir -p /app/data/backups

EXPOSE 8765
CMD ["python", "server.py"]
