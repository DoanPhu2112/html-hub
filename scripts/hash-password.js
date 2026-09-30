import { Database } from "bun:sqlite";
import path from "node:path";

const password = process.argv[2];
if (!password) {
  console.log("Usage: bun scripts/hash-password.js <password>");
  process.exit(1);
}
if (password.length < 8 || password.length > 256) {
  console.log("Password must be 8-256 characters.");
  process.exit(1);
}

const hash = await Bun.password.hash(password, { algorithm: "argon2id" });
console.log(hash);