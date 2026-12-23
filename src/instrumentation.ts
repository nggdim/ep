export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { normalizeEnvironment } = await import("@/lib/server/environment");
  const changed = normalizeEnvironment();
  if (changed.length) console.warn(`Removed literal quotes or escaped line breaks from environment variables: ${changed.join(", ")}`);
}
