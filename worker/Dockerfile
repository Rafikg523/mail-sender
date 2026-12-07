FROM python:3.12-slim
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends gosu \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --create-home appuser
COPY worker/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY worker/worker.py worker/scheduler.py .
COPY shared ./shared
RUN chmod +x /app/shared/entrypoint.sh
ENTRYPOINT ["/app/shared/entrypoint.sh"]
CMD ["python", "worker.py"]
