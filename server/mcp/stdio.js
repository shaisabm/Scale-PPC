import { createInterface } from "node:readline";
import { parseError } from "./protocol.js";

/**
 * Serves `server` over stdio: one JSON-RPC message per line in, one per line out. stdout carries
 * only protocol messages, so anything else is logged to stderr. Resolves when stdin closes.
 */
export function serveStdio(server, { input = process.stdin, output = process.stdout, ctx = {} } = {}) {
  const lines = createInterface({ input, crlfDelay: Infinity });
  const write = message => output.write(`${JSON.stringify(message)}\n`);
  const inFlight = new Set();
  lines.on("line", line => {
    if (!line.trim()) return;
    let body;
    try {
      body = JSON.parse(line);
    } catch {
      write(parseError());
      return;
    }
    // Calls run concurrently; each answer carries its request's id.
    const work = server.handleBody(body, ctx).then(answer => { if (answer) write(answer); });
    inFlight.add(work);
    work.finally(() => inFlight.delete(work));
  });
  return new Promise(resolve => lines.on("close", () => Promise.allSettled([...inFlight]).then(() => resolve())));
}
