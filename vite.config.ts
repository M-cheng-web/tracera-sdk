import { defineConfig } from "vite";

export default defineConfig({
  optimizeDeps: {
    entries: ["tests/browser/fixture/index.html"],
  },
  server: {
    fs: { deny: ["template"] },
  },
  plugins: [
    {
      name: "tracera-browser-contract-delay-route",
      configureServer(server) {
        server.middlewares.use(
          "/__tracera_test_delay",
          (_request, response) => {
            setTimeout(() => {
              if (response.destroyed || response.writableEnded) return;
              response.statusCode = 200;
              response.setHeader("content-type", "text/plain");
              response.end("late");
            }, 250);
          },
        );
      },
    },
  ],
});
