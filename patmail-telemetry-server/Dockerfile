# Multi-stage production build: Node builds patmail-observability-web, Python runs FastAPI + static console.
FROM node:22-alpine AS web-builder
WORKDIR /web
RUN corepack enable
COPY patmail-observability-web/package.json patmail-observability-web/pnpm-lock.yaml patmail-observability-web/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY patmail-observability-web ./
RUN pnpm build

FROM python:3.12-slim AS runtime
WORKDIR /app
COPY patmail-telemetry-server/pyproject.toml ./
COPY patmail-telemetry-server/app ./app
COPY patmail-telemetry-server/migrations ./migrations
COPY --from=web-builder /web/dist ./static

RUN pip install --no-cache-dir --upgrade pip && pip install --no-cache-dir .
RUN python -c "from app.domain.measurement_catalog import TrustedMeasurementCatalog; c = TrustedMeasurementCatalog.from_file(); s = c.summary(); assert s.get('available') and s.get('workflowCount', 0) > 0, f'Invalid catalog: {s}'; print('Verified trusted catalog:', s['catalogVersion'], s['contentDigest'][:12])"

ENV TELEMETRY_HOST=0.0.0.0
ENV TELEMETRY_PORT=8790
ENV TELEMETRY_STATIC_DIR=/app/static
ENV TELEMETRY_ENV=production

EXPOSE 8790

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8790"]
