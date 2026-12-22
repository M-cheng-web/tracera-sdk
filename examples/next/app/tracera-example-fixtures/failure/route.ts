export function GET() {
  return Response.json(
    { ok: false, code: "EXAMPLE_FAILURE" },
    { status: 503 },
  );
}

export const POST = GET;
