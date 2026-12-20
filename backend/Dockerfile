FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1

WORKDIR /app

# 依赖
COPY pyproject.toml ./
RUN pip install --no-cache-dir -e .

# Slim has no fonts. Prefer simplified Chinese for shared CJK glyphs in burned captions.
RUN apt-get update \
    && apt-get install -y --no-install-recommends fontconfig fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*
ENV FC_LANG=zh-cn
COPY scripts/check_caption_fonts.py scripts/
RUN python scripts/check_caption_fonts.py

# 源码
COPY . .

RUN sed -i 's/\r$//' docker-entrypoint.sh && chmod +x docker-entrypoint.sh

EXPOSE 8000
CMD ["./docker-entrypoint.sh"]
