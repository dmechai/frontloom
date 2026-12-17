FROM mcr.microsoft.com/playwright/python:v1.52.0-noble
WORKDIR /srv/render-check
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt && mkdir -p /var/lib/frontloom-render && chown -R pwuser:pwuser /srv/render-check /var/lib/frontloom-render
COPY --chown=pwuser:pwuser app.py navigation.py ./
RUN test "$(id -u pwuser):$(id -g pwuser)" = 1001:1001
USER 1001:1001
ENV RENDER_WORK_ROOT=/var/lib/frontloom-render
EXPOSE 8090
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8090", "--workers", "1", "--timeout-keep-alive", "5"]
