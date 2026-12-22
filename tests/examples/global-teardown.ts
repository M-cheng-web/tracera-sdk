import { rm } from "node:fs/promises";
import { resolve } from "node:path";

export default async function teardown(): Promise<void> {
  await Promise.all([
    rm(resolve("examples/next/.next-runtime-smoke"), {
      recursive: true,
      force: true,
    }),
    rm(resolve("examples/nuxt/.nuxt-runtime-smoke"), {
      recursive: true,
      force: true,
    }),
  ]);
}
