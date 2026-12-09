FROM python:3.13-slim

WORKDIR /app
COPY server.py ./
COPY backend ./backend
COPY static ./static

RUN mkdir -p /app/runs /app/data

ENV HOST=0.0.0.0
ENV PORT=8766
ENV DATA_DIR=/app/data
EXPOSE 8766

CMD ["python", "server.py"]
