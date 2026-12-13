FROM oven/bun:1.4.0-debian

USER root
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates chromium fonts-liberation nginx-light novnc openbox openssl websockify xauth x11vnc xvfb \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN chown bun:bun /app
COPY --chown=bun:bun package.json bun.lock ./
USER bun
RUN bun install --frozen-lockfile --production
COPY --chown=bun:bun src ./src
COPY --chown=bun:bun deploy ./deploy
ENV CODEX_CHATGPT_WEB_HOME=/data
EXPOSE 17842
ENTRYPOINT ["/app/deploy/container.sh"]
CMD ["serve"]
