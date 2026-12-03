# AgentCore Runtime container: ARM64 (Graviton) only; x86 images will not start. The app is one bundled file.
FROM --platform=linux/arm64 node:24.11.1-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY policy.yaml ./policy.yaml
COPY app/ ./app/
USER node
EXPOSE 8080
CMD ["node", "app/runtime.mjs"]
