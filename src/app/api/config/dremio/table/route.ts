import { isDremioPath } from "@/lib/dremio";
import { authorizeConfiguration, configurationError, ConnectionError, parseDremio, readConfigurationBody } from "@/lib/server/connections";
import { DremioClient } from "@/lib/server/dremio";
import { parseDremioToken } from "@/lib/server/dremio-session";

/** Loads a table's columns for the Configuration editor, using a token the administrator types and that is never saved. */
export async function POST(request: Request) {
  try {
    authorizeConfiguration(request);
    const body = await readConfigurationBody(request);
    if (!isDremioPath(body.path)) throw new ConnectionError("Enter the table's full path, for example Sales.Europe.orders.");
    const client = new DremioClient(parseDremio(body.settings), parseDremioToken(body.token), request.signal);
    return Response.json(await client.describeTable(body.path), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Administrators see what Dremio reported; other callers get only the safe message.
    if (error instanceof ConnectionError && error.detail && !error.message.includes(error.detail)) return configurationError(new ConnectionError(`${error.message} ${error.detail}`, error.status));
    return configurationError(error);
  }
}
