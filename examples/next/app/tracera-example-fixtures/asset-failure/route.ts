export function GET() {
  return new Response("missing example resource", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}
