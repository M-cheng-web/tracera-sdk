export function GET() {
  return new Response(".tracera-local-fixture{--tracera-example-loaded:1}", {
    headers: { "content-type": "text/css; charset=utf-8" },
  });
}
