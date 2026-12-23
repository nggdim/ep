import { ConnectionError } from "@/lib/server/connections";
import { withDremio } from "@/lib/server/dremio-access";

export async function POST(request: Request) {
  return withDremio(request, () => "query", async ({ body, client }) => {
    if (typeof body.query !== "string") throw new ConnectionError("Enter a table or folder name to search for.");
    return client.searchTables(body.query);
  });
}
