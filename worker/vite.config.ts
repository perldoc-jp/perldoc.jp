// Worker のビルド。cf build / cf deploy は、このファイルを通して Vite
// (bundler は Rolldown) で src/index.js を 1 つの module にまとめ、
// cloudflare.config.ts の内容と一緒に .cloudflare/output (Build Output) へ
// 書き出す。ビルドの設定はここに足さず、Worker の設定は cloudflare.config.ts に書く
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [cloudflare()] });
