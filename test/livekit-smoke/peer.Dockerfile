FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends espeak-ng && rm -rf /var/lib/apt/lists/*
WORKDIR /fixture
COPY peer.py ./
CMD ["python", "-u", "peer.py"]
