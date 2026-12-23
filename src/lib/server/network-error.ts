import { networkErrorHint } from "@/lib/wire-summary";

export type NetworkFailure = {
  /** Safe to show and log: a system, TLS or HTTP-client code, never an address or message. */
  code: string;
  hint: string;
};

/** Finds the underlying cause of a failed fetch, whose own message is only "fetch failed". */
export function networkFailure(error: unknown): NetworkFailure {
  const queue: unknown[] = [error];
  for (let index = 0; index < queue.length && index < 12; index++) {
    const item = queue[index];
    if (!item || typeof item !== "object") continue;
    const { code, message, name, cause, errors } = item as { code?: unknown; message?: unknown; name?: unknown; cause?: unknown; errors?: unknown };
    if (name === "TimeoutError") return { code: "TIMEOUT", hint: networkErrorHint(undefined, "TimeoutError")! };
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{2,60}$/.test(code)) {
      return {
        code,
        hint: networkErrorHint(code) ?? (/^ERR_(SSL|TLS)|CERT/.test(code)
          ? "The secure connection could not be set up. Check the certificate, and that the address and port use HTTPS."
          : "The connection failed. Check the address, port, firewall and network access from the server."),
      };
    }
    if (message === "unexpected redirect") return { code: "REDIRECT", hint: "The address redirects somewhere else. Redirects are not followed, so use the final address." };
    if (message === "bad port") return { code: "BLOCKED_PORT", hint: "This port cannot be used for web requests. Check the port number." };
    queue.push(cause, ...(Array.isArray(errors) ? errors : []));
  }
  return { code: "UNKNOWN", hint: "The connection failed. Check the address, certificate and network access from the server." };
}
