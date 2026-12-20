/**
 * Permission for AI assistants (aiConsent.ts): stored, withdrawn, read back, the old terms record
 * counts, and every assistant request is refused (and the user asked) without it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AI_CONSENT_EVENT,
  AI_CONSENT_MCP_ERROR,
  aiConsent,
  fromLegacyTerms,
  giveAiConsent,
  hasAiConsent,
  parseConsent,
  requireAiConsent,
  resetAiConsentSession,
  withdrawAiConsent,
} from "./aiConsent";

const oldTerms = {
  version: "2026-11-12",
  acceptedAt: "2026-11-20T10:00:00.000Z",
  appVersion: "1.0",
  lang: "de",
  points: ["hobby", "accuracy", "check", "safety", "ai", "risk"],
};

beforeEach(() => {
  localStorage.clear();
  resetAiConsentSession();
});
afterEach(() => {
  localStorage.clear();
  resetAiConsentSession();
});

describe("parsing", () => {
  it("reads a permission, a withdrawal, and nothing else", () => {
    expect(parseConsent({ acceptedAt: "2026-12-20T12:00:00.000Z", lang: "en" })).toEqual({
      acceptedAt: "2026-12-20T12:00:00.000Z",
      lang: "en",
    });
    expect(parseConsent("false")).toBe(false);
    expect(parseConsent(false)).toBe(false);

    for (const bad of [null, undefined, "", "{", "[]", { lang: "en" }, { acceptedAt: "soon", lang: "en" }]) {
      expect(parseConsent(bad)).toBeNull();
    }
  });

  it("takes the old terms record only with the AI point", () => {
    expect(fromLegacyTerms(oldTerms)?.acceptedAt).toBe(oldTerms.acceptedAt);
    expect(fromLegacyTerms(JSON.stringify(oldTerms))?.lang).toBe("de");
    expect(fromLegacyTerms({ ...oldTerms, points: ["hobby"] })).toBeNull();
    expect(fromLegacyTerms("nonsense")).toBeNull();
  });
});

describe("the permission", () => {
  it("is missing at first, given, kept, and withdrawn", () => {
    expect(hasAiConsent()).toBe(false);

    giveAiConsent("de", new Date("2026-12-20T12:00:00.000Z"));
    expect(aiConsent()).toEqual({ acceptedAt: "2026-12-20T12:00:00.000Z", lang: "de" });

    // Read back after a restart.
    resetAiConsentSession();
    expect(hasAiConsent()).toBe(true);

    withdrawAiConsent();
    expect(hasAiConsent()).toBe(false);
    resetAiConsentSession();
    expect(hasAiConsent()).toBe(false);
  });

  it("counts the terms accepted in an earlier build, until withdrawn", () => {
    localStorage.setItem("meercad.termsAccepted", JSON.stringify(oldTerms));
    expect(hasAiConsent()).toBe(true);

    withdrawAiConsent();
    resetAiConsentSession();
    expect(hasAiConsent()).toBe(false);
  });

  it("refuses an assistant's request without it and asks the user", () => {
    let asked = 0;
    const count = () => asked++;
    window.addEventListener(AI_CONSENT_EVENT, count);

    expect(() => requireAiConsent()).toThrow(AI_CONSENT_MCP_ERROR);
    expect(asked).toBe(1);

    giveAiConsent("en");
    expect(() => requireAiConsent()).not.toThrow();
    expect(asked).toBe(1);
    window.removeEventListener(AI_CONSENT_EVENT, count);
  });
});
