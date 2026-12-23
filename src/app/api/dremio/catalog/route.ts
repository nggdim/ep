import { ConnectionError } from "@/lib/server/connections";
import { withDremio } from "@/lib/server/dremio-access";

export async function POST(request: Request) {
  return withDremio(request, () => "catalog", async ({ body, client }) => {
    if ((body.id !== undefined && typeof body.id !== "string") || (body.pageToken !== undefined && (typeof body.pageToken !== "string" || body.pageToken.length > 4000))) {
      throw new ConnectionError("Choose a valid Dremio folder.");
    }
    return client.listCatalog(body.id, body.pageToken as string | undefined);
  });
}
