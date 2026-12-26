FROM python:3.12-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends nodejs && rm -rf /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY frontloom ./frontloom
COPY frontloom /workspace/frontloom/frontloom
COPY README.md LICENSE requirements.txt /workspace/frontloom/
RUN mkdir -p /app/data
ENV DATA_DIR=/app/data ISOLATE_BROWSER_WORKSPACES=true ALLOW_BROWSER_CHANNEL=true
EXPOSE 8794
CMD ["uvicorn", "frontloom.app:app", "--host", "0.0.0.0", "--port", "8794"]
