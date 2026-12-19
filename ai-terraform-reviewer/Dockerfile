FROM node:22-alpine

RUN apk add --no-cache dumb-init

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

COPY src ./src

# Run as the unprivileged user that ships with the node image.
RUN chown -R node:node /app
USER node

ENV NODE_ENV=production

ENTRYPOINT ["dumb-init", "--", "node", "src/cli.js"]
CMD ["--help"]
