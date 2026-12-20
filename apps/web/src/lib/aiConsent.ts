/**
 * The user's permission for AI assistants (MCP) to read and change their designs. An assistant sends
 * what it reads to its provider, so it needs explicit permission first (App Review Guideline 5.1.2(i)).
 * Asked when assistants are switched on or when one first asks for something; switching assistants
 * off withdraws it. Kept like the tour flag: on the Mac in the flags every meerCAD shares, elsewhere
 * in this app's localStorage. Only on the device; nothing is sent anywhere.
 */
import { desktop } from "./persistence";
import { uiTesting } from "./uitestFlag";

/** Key in the shared flags (Mac) and, with "meercad.", in localStorage. */
export const AI_CONSENT_KEY = "aiConsent";

const LOCAL_KEY = `meercad.${AI_CONSENT_KEY}`;
/**
 * The terms screen of the builds before the App Store start had the user tick that the assistant can
 * make mistakes ("ai") and accept: that counts as permission, so those Macs keep working with their
 * assistants.
 */
const LEGACY_TERMS_KEY = "termsAccepted";

/** Opens the permission dialog (AiConsentDialog); `detail.enable` switches assistants on once allowed. */
export const AI_CONSENT_EVENT = "meercad:ai-consent";

/** What an MCP call gets without permission. */
export const AI_CONSENT_MCP_ERROR =
  "The user must first allow AI assistants in meerCAD (Der Nutzer muss KI-Assistenten zuerst in meerCAD erlauben). Ask them to confirm the question meerCAD shows now; then try again.";

export interface AiConsent {
  /** When, as an ISO date. */
  acceptedAt: string;
  /** Interface language the question was shown in. */
  lang: string;
}

/** A stored value: a permission, `false` for withdrawn, null for never answered or unreadable. */
export function parseConsent(raw: unknown): AiConsent | false | null {
  let v = raw;

  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }

  if (v === false) return false;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;

  const r = v as Record<string, unknown>;
  if (typeof r["acceptedAt"] !== "string" || Number.isNaN(Date.parse(r["acceptedAt"]))) return null;
  if (typeof r["lang"] !== "string") return null;

  return { acceptedAt: r["acceptedAt"], lang: r["lang"] };
}

/** The old terms record, if it accepted the "ai" point: counts as permission given then. */
export function fromLegacyTerms(raw: unknown): AiConsent | null {
  let v = raw;

  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }

  if (!v || typeof v !== "object" || Array.isArray(v)) return null;

  const r = v as Record<string, unknown>;
  if (!Array.isArray(r["points"]) || !r["points"].includes("ai")) return null;
  if (typeof r["acceptedAt"] !== "string" || Number.isNaN(Date.parse(r["acceptedAt"]))) return null;

  return { acceptedAt: r["acceptedAt"], lang: typeof r["lang"] === "string" ? r["lang"] : "" };
}

/** Given or withdrawn in this window since it started (the shared flags are only read at start). */
let session: AiConsent | false | undefined;

function stored(key: string): unknown {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The permission in force, or null. */
export function aiConsent(): AiConsent | null {
  if (session !== undefined) return session || null;

  for (const raw of [desktop?.shared?.initial[AI_CONSENT_KEY], stored(LOCAL_KEY)]) {
    const c = parseConsent(raw);
    if (c !== null) return c || null;
  }

  for (const raw of [desktop?.shared?.initial[LEGACY_TERMS_KEY], stored(`meercad.${LEGACY_TERMS_KEY}`)]) {
    const c = fromLegacyTerms(raw);
    if (c) return c;
  }

  return null;
}

/**
 * Whether assistants may work. Also when a UI test started the app (apps/ios/uitests): a test
 * simulator is installed anew each time and has nobody to answer. Nothing is stored for that.
 */
export const hasAiConsent = (): boolean => aiConsent() !== null || uiTesting();

function keep(value: AiConsent | false): void {
  session = value;
  void desktop?.shared?.set(AI_CONSENT_KEY, value).catch(() => undefined);

  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify(value));
  } catch {
    // On the Mac the shared flags keep it; elsewhere the question comes again next start.
  }
}

export function giveAiConsent(lang: string, now: Date = new Date()): void {
  keep({ acceptedAt: now.toISOString(), lang });
}

export function withdrawAiConsent(): void {
  keep(false);
}

/** Asks the user (the dialog opens), e.g. when assistants are switched on. */
export function askAiConsent(enable = false): void {
  window.dispatchEvent(new CustomEvent(AI_CONSENT_EVENT, { detail: { enable } }));
}

/**
 * Every assistant request (mcpBridge) first: without permission it is refused with
 * AI_CONSENT_MCP_ERROR and the user is asked.
 */
export function requireAiConsent(): void {
  if (hasAiConsent()) return;

  askAiConsent();

  throw new Error(AI_CONSENT_MCP_ERROR);
}

/** For tests: forget what this window was told. */
export function resetAiConsentSession(): void {
  session = undefined;
}
