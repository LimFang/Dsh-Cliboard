FROM node:24.22.3-bookworm-slim
WORKDIR /app
COPY protocol.mjs database.mjs server.mjs main.mjs ./
RUN install -d -o node -g node /state
USER node
ENV DSH_RESEARCH_BIND=0.0.0.0 DSH_RESEARCH_DATABASE=/state/research.sqlite
EXPOSE 8098
CMD ["node", "main.mjs"]
