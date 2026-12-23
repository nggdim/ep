import { isDremioPath } from "@/lib/dremio";
import { ConnectionError } from "@/lib/server/connections";
import { withDremio } from "@/lib/server/dremio-access";
import { describeDremioTable, previewDremioTable } from "@/lib/server/dremio-source";

/** Table columns by default; `preview: true` runs a query for the first rows. */
export async function POST(request: Request) {
  return withDremio(request, (body) => body.preview === true ? "query" : "catalog", async ({ body, client, settings, session }) => {
    let path = body.path;
    if (path === undefined && typeof body.schema === "string" && typeof body.name === "string") path = await client.resolvePath(body.schema, body.name);
    if (!isDremioPath(path)) throw new ConnectionError("Choose a valid Dremio table.");
    if (body.preview === true) return previewDremioTable(client, path);
    return describeDremioTable(client, settings, session.owner, path);
  });
}
