#!/usr/bin/env bash
set -euo pipefail

if ! command -v psql >/dev/null 2>&1 || ! command -v ffmpeg >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends postgresql-client ffmpeg
fi

sed -i '/case \$- in/,/esac/d' ~/.bashrc 2>/dev/null || true
VENV_BIN="$(pwd)/backend/.venv/bin"
grep -qxF "export PATH=\"$VENV_BIN:\$PATH\"" ~/.bashrc || echo "export PATH=\"$VENV_BIN:\$PATH\"" >> ~/.bashrc
grep -qxF 'export TEST_DATABASE_URL="postgresql+psycopg://inspiration:inspiration@127.0.0.1:5432/inspiration_test"' ~/.bashrc || echo 'export TEST_DATABASE_URL="postgresql+psycopg://inspiration:inspiration@127.0.0.1:5432/inspiration_test"' >> ~/.bashrc

MINIO_IMAGE="inspiration-minio:source-7aac2a2c5b7c"
MINIO_REF="7aac2a2c5b7c882e68c1ce017d8256be2feea27f"
if ! docker image inspect "$MINIO_IMAGE" >/dev/null 2>&1; then
  if command -v go >/dev/null 2>&1; then
    TMP_DIR="$(mktemp -d)"
    trap 'rm -rf "$TMP_DIR"' EXIT
    mkdir -p "$TMP_DIR/src" "$TMP_DIR/out"
    git -C "$TMP_DIR/src" init .
    git -C "$TMP_DIR/src" remote add origin https://github.com/minio/minio.git
    git -C "$TMP_DIR/src" fetch --depth 1 origin "$MINIO_REF"
    git -C "$TMP_DIR/src" checkout --detach FETCH_HEAD
    test "$(git -C "$TMP_DIR/src" rev-parse HEAD)" = "$MINIO_REF"
    (
      cd "$TMP_DIR/src"
      CGO_ENABLED=0 GOOS=linux GOARCH="$(go env GOARCH)" go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$TMP_DIR/out/minio" .
    )
    cp "$TMP_DIR/src/LICENSE" "$TMP_DIR/out/LICENSE"
    cat > "$TMP_DIR/out/Dockerfile" <<'EOF'
FROM alpine:3.22
RUN apk add --no-cache ca-certificates curl \
    && addgroup -g 1000 minio && adduser -D -u 1000 -G minio minio \
    && mkdir -p /data /usr/share/doc/minio && chown minio:minio /data
COPY minio /usr/bin/minio
COPY LICENSE /usr/share/doc/minio/LICENSE
LABEL org.opencontainers.image.source="https://github.com/minio/minio" \
      org.opencontainers.image.revision="7aac2a2c5b7c882e68c1ce017d8256be2feea27f" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
USER minio
EXPOSE 9000 9001
ENTRYPOINT ["/usr/bin/minio"]
CMD ["server", "/data", "--console-address", ":9001"]
EOF
    docker build -t "$MINIO_IMAGE" "$TMP_DIR/out"
  else
    docker build -t "$MINIO_IMAGE" deploy/production/minio
  fi
fi

docker compose -f deploy/docker-compose.yml up -d postgres redis minio

for i in $(seq 1 60); do
  pg_isready -h 127.0.0.1 -p 5432 -U inspiration -d inspiration >/dev/null 2>&1 && break
  sleep 1
done
pg_isready -h 127.0.0.1 -p 5432 -U inspiration -d inspiration >/dev/null

for i in $(seq 1 30); do
  docker compose -f deploy/docker-compose.yml exec -T redis redis-cli ping 2>/dev/null | grep -q PONG && break
  sleep 1
done
docker compose -f deploy/docker-compose.yml exec -T redis redis-cli ping | grep -q PONG

for i in $(seq 1 60); do
  curl -fsS http://127.0.0.1:9000/minio/health/ready >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:9000/minio/health/ready >/dev/null

PGPASSWORD=inspiration psql -h 127.0.0.1 -U inspiration -d inspiration -c 'CREATE EXTENSION IF NOT EXISTS vector;' >/dev/null
PGPASSWORD=inspiration psql -h 127.0.0.1 -U inspiration -d postgres -tc "SELECT 1 FROM pg_database WHERE datname = 'inspiration_test'" | grep -q 1 || PGPASSWORD=inspiration psql -h 127.0.0.1 -U inspiration -d postgres -c 'CREATE DATABASE inspiration_test OWNER inspiration;'
PGPASSWORD=inspiration psql -h 127.0.0.1 -U inspiration -d inspiration_test -c 'CREATE EXTENSION IF NOT EXISTS vector;' >/dev/null

[ -x backend/.venv/bin/python ] || python3 -m venv backend/.venv
DEPS_SHA="$(sha256sum backend/pyproject.toml | awk '{print $1}')"
if [ ! -f backend/.venv/.deps-sha256 ] || [ "$(awk '{print $1}' backend/.venv/.deps-sha256)" != "$DEPS_SHA" ]; then
  backend/.venv/bin/pip install --no-input -e './backend[dev]'
  backend/.venv/bin/pip check
  sha256sum backend/pyproject.toml > backend/.venv/.deps-sha256
fi

if [ ! -f backend/.env ]; then
  sed -e 's/@postgres:5432/@127.0.0.1:5432/g' \
      -e 's|redis://redis:|redis://127.0.0.1:|g' \
      -e 's/MINIO_ENDPOINT=minio:/MINIO_ENDPOINT=127.0.0.1:/g' \
      backend/.env.example > backend/.env
fi

(cd backend && .venv/bin/alembic upgrade head && .venv/bin/python -m app.seed)

LOCK_SHA="$(sha256sum frontend/package-lock.json | awk '{print $1}')"
if [ ! -d frontend/node_modules ] || [ ! -f frontend/node_modules/.package-lock.sha256 ] || [ "$(awk '{print $1}' frontend/node_modules/.package-lock.sha256)" != "$LOCK_SHA" ]; then
  (cd frontend && npm ci)
  sha256sum frontend/package-lock.json > frontend/node_modules/.package-lock.sha256
fi
