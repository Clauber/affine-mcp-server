#!/usr/bin/env node
// Read-only check that an AFFiNE stack and a server build are worth driving with the contract suites.
// Exit 0 only when every line is OK.
import { existsSync } from "node:fs";
import { CONTRACT_TOOLS, config, gitInfo, startServer } from "./harness.mjs";

const expectedVersion = process.env.AFFINE_EXPECT_VERSION || "0.27.4";
let failed = false;
const report = (ok, message) => {
  if (!ok) failed = true;
  console.log(`${ok ? "OK  " : "FAIL"} ${message}`);
};

try {
  const info = await (await fetch(`${config.baseUrl}/info`, { signal: AbortSignal.timeout(5000) })).json();
  report(info.compatibility === expectedVersion, `AFFiNE at ${config.baseUrl} reports ${info.compatibility} (expected ${expectedVersion})`);
} catch (error) {
  report(false, `AFFiNE at ${config.baseUrl} unreachable: ${error.message}`);
}

try {
  const response = await fetch(`${config.baseUrl}/api/auth/sign-in`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: config.email, password: config.password }),
    signal: AbortSignal.timeout(10000),
  });
  await response.body?.cancel();
  report(response.status === 200, `admin sign-in returns ${response.status}`);
} catch (error) {
  report(false, `admin sign-in failed: ${error.message}`);
}

const git = gitInfo(config.entry);
report(existsSync(config.entry), `server entry ${config.entry} @ ${git.sha ?? "unknown sha"}${git.dirty ? " (tracked changes present)" : ""}`);
if (existsSync(config.entry)) {
  let server;
  try {
    server = await startServer({ label: "doctor" });
    const tools = await server.toolNames();
    const missing = CONTRACT_TOOLS.filter(name => !tools.includes(name));
    report(missing.length === 0, `${CONTRACT_TOOLS.length - missing.length}/${CONTRACT_TOOLS.length} affine_* contract tools registered${missing.length ? `; missing ${missing.join(", ")}` : ""}`);
  } catch (error) {
    report(false, `server did not start: ${error.message.split("\n")[0]}`);
  } finally {
    await server?.close();
  }
}

process.exit(failed ? 1 : 0);
