// Creates .dev.vars with a random SESSION_SECRET for local development. Never touches an existing
// file. Usage: node scripts/init-dev-vars.mjs [directory]
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";

const file = path.join(process.argv[2] ?? ".", ".dev.vars");
try {
  writeFileSync(file, `SESSION_SECRET="${randomBytes(32).toString("hex")}"\n`, {
    flag: "wx",
    mode: 0o600,
  });
  console.log(`Created ${file} with a random SESSION_SECRET`);
} catch (err) {
  if (err.code !== "EEXIST") throw err;
}
