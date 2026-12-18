/**
 * The desktop app's own Chrome on the Mac (`web/electron/src/macChromeHost.js`):
 * the bridge's feature detection, this device's id, and the server's binding of
 * a session to the desktop that runs its agent's browser actions.
 */

import { authenticatedFetch } from "@/lib/identity";

export interface MacChromeAgentRequest {
  sessionId: string;
  op: "navigate" | "screenshot" | "perform" | "tabs";
  deadlineAt: number;
  url?: string;
  action?: string;
  params?: Record<string, unknown>;
}

export interface MacChromeAgentResult {
  ok: boolean;
  error?: string;
  result?: string;
  dataUrl?: string;
  data?: Record<string, unknown>;
}

export type MacChromeConsentOp = "get" | "ask" | "allow" | "revoke";

/** The desktop bridge's Mac Chrome surface (`preload.js`); absent off macOS and in older shells. */
export interface MacChromeBridge {
  version: number;
  deviceId: () => Promise<string>;
  /** `get` answers `true`, `false` or `null` (not asked); `ask` shows the dialog unless answered. */
  consent: (
    sessionId: string,
    op: MacChromeConsentOp,
    options?: { sessionTitle?: string },
  ) => Promise<boolean | null>;
  agent: (request: MacChromeAgentRequest) => Promise<MacChromeAgentResult>;
}

function isMacChromeBridge(value: unknown): value is MacChromeBridge {
  if (!value || typeof value !== "object") return false;
  const bridge = value as Partial<MacChromeBridge>;
  return (
    typeof bridge.deviceId === "function" &&
    typeof bridge.consent === "function" &&
    typeof bridge.agent === "function"
  );
}

export function macChromeBridge(): MacChromeBridge | null {
  if (typeof window === "undefined") return null;
  const desktop = (window as { omnigentDesktop?: { macChrome?: unknown } }).omnigentDesktop;
  const candidate = desktop?.macChrome;
  return isMacChromeBridge(candidate) ? candidate : null;
}

// Known once the bridge answers, so event listeners can decide synchronously.
let knownDeviceId: string | null = null;

/** This desktop's device id, or null without a Mac Chrome bridge. */
export async function macChromeDeviceId(): Promise<string | null> {
  if (knownDeviceId) return knownDeviceId;
  const bridge = macChromeBridge();
  if (!bridge) return null;
  knownDeviceId = await bridge.deviceId();
  return knownDeviceId;
}

/** Whether this desktop runs an agent action on its Mac Chrome rather than the embedded browser. */
export function runsOnThisMacChrome(event: {
  macChromeEligible?: boolean;
  boundDevice?: string | null;
}): boolean {
  return (
    event.macChromeEligible === true &&
    knownDeviceId !== null &&
    typeof event.boundDevice === "string" &&
    event.boundDevice === knownDeviceId
  );
}

function bindingPath(sessionId: string): string {
  return `/v1/sessions/${encodeURIComponent(sessionId)}/resources/chrome_browser/desktop`;
}

/**
 * The device the session's Chrome browser is bound to: a device id, `null` when
 * unbound, or `undefined` when this user can't bind it (not the owner, or the
 * server has no Chrome browser).
 */
export async function sessionBinding(sessionId: string): Promise<string | null | undefined> {
  try {
    const response = await authenticatedFetch(bindingPath(sessionId));
    if (!response.ok) return undefined;
    const body = (await response.json()) as { device_id?: unknown };
    return typeof body.device_id === "string" ? body.device_id : null;
  } catch {
    return undefined;
  }
}

/** Bind (or, with `null`, unbind) the session's Chrome browser to a device; true when it took. */
export async function bindSession(sessionId: string, deviceId: string | null): Promise<boolean> {
  try {
    const response = await authenticatedFetch(bindingPath(sessionId), {
      method: "PUT",
      retryRateLimited: true,
      // A newer binding supersedes a refused one still retrying, which would undo it.
      replaces: `session:${sessionId}:chrome_browser_desktop`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_id: deviceId }),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// Prime the id at load, so the first action's listeners already know it.
void macChromeDeviceId().catch(() => {});
