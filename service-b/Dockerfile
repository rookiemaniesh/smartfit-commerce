# Built with the REPO ROOT as context (see docker-compose.yml) so the image
# includes shared/schemas — the cross-service payload contracts.
FROM python:3.12-slim
WORKDIR /app
COPY service-b/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY service-b/app ./app
COPY shared/schemas ./shared/schemas
EXPOSE 8000
CMD ["python", "-m", "app.main"]
