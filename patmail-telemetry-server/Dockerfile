FROM python:3.12-slim

WORKDIR /app

COPY pyproject.toml ./
COPY app ./app
COPY migrations ./migrations

RUN pip install --no-cache-dir --upgrade pip && pip install --no-cache-dir .

ENV TELEMETRY_HOST=0.0.0.0
ENV TELEMETRY_PORT=8790
ENV TELEMETRY_DATABASE_URL=sqlite:///./data/telemetry.db

EXPOSE 8790

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8790"]
