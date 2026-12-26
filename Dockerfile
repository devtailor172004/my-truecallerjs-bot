FROM denoland/deno:latest

WORKDIR /app

COPY . .

EXPOSE 8000

CMD ["deno", "run", "--unstable-kv", "--allow-net", "--allow-env", "--allow-read=/app,/data,/deno-dir", "--allow-write=/data,/deno-dir", "index.ts"]
