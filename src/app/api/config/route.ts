import {
  authorizeConfiguration, configurationError, configuredDatabase, configuredDremio, ConnectionError, loadConnections,
  publicConnections, readConfigurationBody, saveConnection, saveDremio,
} from "@/lib/server/connections";
import { DEFAULT_CONNECTIONS } from "@/lib/connections";

export async function GET(request: Request) {
  try {
    authorizeConfiguration(request);
    // Database problems must not lock administrators out of the page where they are fixed, so the error is part of the reply.
    const connections = await loadConnections().then(publicConnections, async (error: unknown) => {
      if (!(error instanceof ConnectionError)) throw error;
      const database = await configuredDatabase().catch(() => undefined);
      return { ...publicConnections({ ...DEFAULT_CONNECTIONS, ...(database ? { database } : {}) }), loadError: error.message };
    });
    // A Dremio problem must not block access to the model and database settings needed to repair the rest.
    const dremio = await configuredDremio().then((settings) => settings ? { dremio: settings } : {}, (error: unknown) => ({
      dremioError: error instanceof ConnectionError ? error.message : "Saved Dremio settings could not be read from the server bootstrap file.",
    }));
    return Response.json({ ...connections, ...dremio }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return configurationError(error); }
}

export async function PUT(request: Request) {
  try {
    authorizeConfiguration(request);
    const body = await readConfigurationBody(request);
    if (body.kind === "dremio") return Response.json({ dremio: await saveDremio(body.settings) }, { headers: { "Cache-Control": "no-store" } });
    if (body.kind !== "api" && body.kind !== "database") throw new ConnectionError("Choose api, database or dremio.");
    return Response.json(await saveConnection(body.kind, body.settings), { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return configurationError(error); }
}
