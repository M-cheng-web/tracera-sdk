import { createTraceraUniApp } from "@tracera/uniapp";

export const tracera = createTraceraUniApp({
  uni,
  serverUrl: "https://tracera.example.com/api",
  accessKey: "replace-with-application-access-key",
  service: { name: "uniapp-consumer", environment: "verification" },
});
