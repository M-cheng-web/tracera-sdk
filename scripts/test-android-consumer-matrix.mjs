import { execFileSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const gradle = path.join(root, "native/android/gradlew");
const variants = [
  {
    agp: "8.9.1",
    kotlin: "2.1.20",
    tasks: [
      ":app:assembleDebug",
      ":app:assembleRelease",
      ":core-app:assembleDebug",
      ":core-app:assembleRelease",
    ],
  },
  {
    agp: "8.7.3",
    kotlin: "2.1.20",
    tasks: [":app:assembleDebug", ":core-app:assembleDebug"],
  },
];

for (const variant of variants) {
  execFileSync(
    gradle,
    [
      "-p",
      "consumers/android",
      `-Ptracera.agp.version=${variant.agp}`,
      `-Ptracera.kotlin.version=${variant.kotlin}`,
      ...variant.tasks,
    ],
    { cwd: root, stdio: "inherit" },
  );
  process.stdout.write(
    `verified Android consumer with AGP ${variant.agp} and Kotlin ${variant.kotlin}\n`,
  );
}
