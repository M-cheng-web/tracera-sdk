export function GET() {
  return Response.json({ ok: false, code: "BUSINESS_REJECTED" });
}

export const POST = GET;
