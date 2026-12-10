import path from "node:path";
import sourceCopy from "./src/locales/zh/core.json";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), {
    name: "default-document-language",
    transformIndexHtml(html) {
      const escape = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
      return html.replace("__APP_TITLE__", escape(sourceCopy.appTitle)).replace("__APP_DESCRIPTION__", escape(sourceCopy.appDescription));
    },
  }],
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  server: {
    port: 5173,
    proxy: {
      // OAuth metadata and resource indicators use the public origin seen by the client.
      "^/(?:\\.well-known/oauth-|api/v1/(?:agent-oauth/|mcp(?:$|[?])|oauth/userinfo|projects/[^/]+/(?:mcp|agent/connection/(?:chatgpt|cli))))": {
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
