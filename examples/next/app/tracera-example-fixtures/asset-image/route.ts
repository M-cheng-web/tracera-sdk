export function GET() {
  return new Response(
    "<svg xmlns='http://www.w3.org/2000/svg' width='150' height='84'><rect width='150' height='84' fill='#175cd3'/><text x='18' y='48' fill='white'>Local asset</text></svg>",
    { headers: { "content-type": "image/svg+xml; charset=utf-8" } },
  );
}
