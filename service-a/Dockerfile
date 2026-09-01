# Built with the REPO ROOT as context (see docker-compose.yml) so the image
# can include shared/schemas — the cross-service payload contracts — without
# copy-pasting them into this service.
FROM node:22-slim AS build
WORKDIR /app
COPY service-a/package*.json ./
RUN npm ci
COPY service-a/tsconfig.json ./
COPY service-a/src ./src
RUN npm run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY service-a/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY service-a/migrations ./migrations
COPY shared/schemas ./shared/schemas
COPY service-a/openapi.yaml ./openapi.yaml
EXPOSE 3000
CMD ["node", "dist/api/server.js"]
