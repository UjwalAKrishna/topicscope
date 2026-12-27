FROM node:24-alpine AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json tsconfig.ui.json ./
COPY src ./src
COPY ui ./ui
RUN npm run build

FROM node:24-alpine
WORKDIR /app
COPY package.json LICENSE ./
COPY --from=build /src/dist ./dist
COPY ui/index.html ui/styles.css ui/favicon.svg ./ui/
RUN install -d -o node -g node /data
VOLUME /data
EXPOSE 18600
USER node
# Inside a container, loopback cannot be reached from outside. Publish the port on 127.0.0.1.
ENTRYPOINT ["node", "/app/dist/cli.js", "--host", "0.0.0.0", "--data", "/data"]
