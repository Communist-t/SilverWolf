#!/bin/sh
set -e

# 通过环境变量注入后端 API 地址和前端基址
# API_BASE: 后端 API 地址（例如 http://localhost:3000 或 https://api.example.com）
# FRONTEND_BASE: 前端页面基址（例如 https://app.example.com）
# BACKEND_URL: 同域反向代理的后端上游（例如 http://backend:3000），
#              设置后 API/SSE 走同域（推荐，避免跨域与 SSE 缓冲问题），API_BASE 被忽略

CONFIG_FILE=/usr/share/nginx/html/config.js
NGINX_CONF=/etc/nginx/conf.d/default.conf

if [ -n "$BACKEND_URL" ]; then
  # 启用 nginx 中预置的 API 代理块，并替换上游地址
  sed -i "s|# __PROXY_BLOCK_START__||; s|# __PROXY_BLOCK_END__||; s|__BACKEND_URL__|$BACKEND_URL|g" "$NGINX_CONF"
  echo "[frontend] BACKEND_URL set to: $BACKEND_URL (同域代理模式)"
  # 同域代理时前端与 API 同源，无需 API_BASE 注入
  API_BASE=""
else
  # 未启用代理时移除整个代理块，避免 __BACKEND_URL__ 残留导致 nginx 语法错误
  sed -i "/# __PROXY_BLOCK_START__/,/# __PROXY_BLOCK_END__/d" "$NGINX_CONF"
  echo "[frontend] 未设置 BACKEND_URL，使用静态+跨域模式"
fi

if [ -n "$API_BASE" ]; then
  sed -i "s|window.__SILVER_WOLF_API_BASE__ ?? \"\"|window.__SILVER_WOLF_API_BASE__ ?? \"$API_BASE\"|" "$CONFIG_FILE"
  echo "[frontend] API_BASE set to: $API_BASE"
fi

if [ -n "$FRONTEND_BASE" ]; then
  sed -i "s|window.__SILVER_WOLF_FRONTEND_BASE__ ?? \"\"|window.__SILVER_WOLF_FRONTEND_BASE__ ?? \"$FRONTEND_BASE\"|" "$CONFIG_FILE"
  echo "[frontend] FRONTEND_BASE set to: $FRONTEND_BASE"
fi

exec nginx -g 'daemon off;'
