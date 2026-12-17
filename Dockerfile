# DocuFlow image: n8n + the DocuFlow scripts + Tesseract OCR. Used for both the n8n and the dashboard containers.
FROM node:22-bookworm-slim

ARG N8N_VERSION=2.25.7
# tesseract + poppler: OCR for images and scanned PDFs. python3/make/g++ are only needed while npm builds n8n.
RUN apt-get update \
 && apt-get install -y --no-install-recommends tesseract-ocr tesseract-ocr-eng poppler-utils ca-certificates python3 make g++ \
 && npm install -g n8n@${N8N_VERSION} \
 && npm cache clean --force \
 && apt-get purge -y python3 make g++ && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node . .
USER node
ENV N8N_USER_FOLDER=/home/node
EXPOSE 5678 3000
CMD ["node", "docker/start.js"]
