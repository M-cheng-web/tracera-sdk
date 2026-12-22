import { createSSRApp } from "vue";
import App from "./App.vue";
import "./tracera";

export function createApp() {
  return { app: createSSRApp(App) };
}
