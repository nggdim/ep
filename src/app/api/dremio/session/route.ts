import type { DremioSettings } from "@/lib/connections";
import type { DremioSessionStatus } from "@/lib/dremio";
import { configurationError, configuredDremio, loadSavedDremio, readConfigurationBody } from "@/lib/server/connections";
import { DremioClient } from "@/lib/server/dremio";
import { acquireDremio, checkDremioOrigin, dremioJson } from "@/lib/server/dremio-access";
import { clearDremioSession, createDremioSession, findDremioSession, parseDremioToken } from "@/lib/server/dremio-session";

function connected(settings: DremioSettings, { expiresAt, owner }: { expiresAt: number; owner: string }): DremioSessionStatus {
  return {
    configured: true, connected: true, expiresAt, account: owner.slice(0, 16),
    suggested: settings.tables.map(({ path, title, description }) => ({ path, title, description })),
  };
}

export async function GET(request: Request) {
  try {
    const settings = await configuredDremio();
    if (!settings) return dremioJson({ configured: false, connected: false } satisfies DremioSessionStatus);
    const session = findDremioSession(request, settings);
    return dremioJson(session ? connected(settings, session) : { configured: true, connected: false } satisfies DremioSessionStatus);
  } catch (error) { return configurationError(error); }
}

export async function POST(request: Request) {
  let release: (() => void) | undefined;
  try {
    checkDremioOrigin(request);
    const settings = await loadSavedDremio();
    const token = parseDremioToken((await readConfigurationBody(request)).token);
    release = acquireDremio("connect", "connect");
    // An accepted catalog request proves the token works before it is remembered.
    await new DremioClient(settings, token, request.signal).listCatalog();
    const session = createDremioSession(request, settings, token);
    return dremioJson(connected(settings, session), { "Set-Cookie": session.cookie });
  } catch (error) { return configurationError(error); } finally { release?.(); }
}

export async function DELETE(request: Request) {
  try {
    checkDremioOrigin(request);
    return dremioJson({ configured: true, connected: false } satisfies DremioSessionStatus, { "Set-Cookie": clearDremioSession(request) });
  } catch (error) { return configurationError(error); }
}
