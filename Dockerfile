FROM python:3.12-slim AS runtime
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends nodejs && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY frontloom ./frontloom
RUN mkdir -p /app/data
ENV DATA_DIR=/app/data
EXPOSE 8080
CMD ["uvicorn", "frontloom.app:app", "--host", "0.0.0.0", "--port", "8080"]

FROM runtime AS public-workspace
COPY --from=runtime /app/frontloom /workspace/frontloom/frontloom
COPY README.md LICENSE requirements.txt /workspace/frontloom/

FROM runtime AS standalone
