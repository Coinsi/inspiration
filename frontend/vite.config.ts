import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  server: {
    port: 5173,
    proxy: {
      // OAuth metadata and resource indicators use the public origin seen by the client.
      "^/(?:\\.well-known/oauth-|api/v1/(?:agent-oauth/|projects/[^/]+/(?:mcp|agent/connection/(?:chatgpt|cli))))": {
        target: process.env.VITE_API_PROXY_TARGET || "http://localhost:8000",
        changeOrigin: false,
      },
      // 前端 /api 代理到后端,避免跨域
      "/api": {
        target: process.env.VITE_API_PROXY_TARGET || "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
});
