export function GET() {
  return new Response("globalThis.__TRACERA_EXAMPLE_ASSET__ = 'loaded';", {
    headers: { "content-type": "text/javascript; charset=utf-8" },
  });
}
