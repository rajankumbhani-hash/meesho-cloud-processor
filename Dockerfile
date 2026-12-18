FROM mcr.microsoft.com/playwright:v1.49.1-jammy

WORKDIR /app

COPY package*.json ./
RUN npm install --omit=dev

COPY . .

RUN mkdir -p uploads sessions

ENV PORT=3000
EXPOSE 3000

CMD ["node", "server.js"]
