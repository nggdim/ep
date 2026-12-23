import {
  authorizeConfiguration, configurationError, ConnectionError, loadConnections,
  configuredDatabase, parseApi, parseDatabase, parseDremio, readConfigurationBody, testApi, testDatabase,
} from "@/lib/server/connections";
import { checkDeployment } from "@/lib/server/deployment-check";
import { diagnoseDremio } from "@/lib/server/dremio-diagnostics";
import { parseDremioToken } from "@/lib/server/dremio-session";

export async function POST(request: Request) {
  try {
    authorizeConfiguration(request);
    const body = await readConfigurationBody(request);
    if (body.kind !== "api" && body.kind !== "database" && body.kind !== "dremio" && body.kind !== "deployment") throw new ConnectionError("Choose api, database, dremio or deployment.");
    // These two report each step, so a failed check is still a successful response.
    const token = typeof body.token === "string" && body.token.trim() ? parseDremioToken(body.token) : undefined;
    const result = body.kind === "deployment" ? await checkDeployment(request)
      : body.kind === "dremio" ? await diagnoseDremio(parseDremio(body.settings), token, request.signal)
      : body.kind === "api"
      ? await testApi(parseApi(body.settings, (await loadConnections()).api))
      : await testDatabase(parseDatabase(body.settings, await configuredDatabase()));
    return Response.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return configurationError(error); }
}
