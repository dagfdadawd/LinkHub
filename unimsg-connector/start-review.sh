#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p review-secrets
if [ ! -s review-secrets/reviewer.txt ]; then
  openssl rand -hex 16 >review-secrets/reviewer.txt
fi
mode=--build
if [ "${1:-}" = "--offline" ]; then mode=--no-build; fi
export REVIEW_PORT=${REVIEW_PORT:-3088}
docker compose -f compose.review.yml up "$mode" --wait --wait-timeout 180
printf '%s\n' "http://127.0.0.1:$REVIEW_PORT  账号 reviewer，密码见 review-secrets/reviewer.txt。请通过私密渠道交付。"
