export function GET() {
  return Response.json({ ok: true, source: "next-example" });
}

export const POST = GET;
