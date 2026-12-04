FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 3000
# Apply migrations, seed the demo tenants (idempotent), then start the API
CMD ["sh", "-c", "npm run migrate && npm run seed && node src/server.js"]
