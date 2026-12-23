export async function GET() {
  await new Promise((resolve) => setTimeout(resolve, 3_200));
  return Response.json({ ok: true, slow: true, source: "next-example" });
}

export const POST = GET;
