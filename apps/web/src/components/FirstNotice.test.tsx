/**
 * First start without a licence screen (App Review 2.4.5(vi)): the notice card blocks nothing and is
 * put away for good; assistants are switched on only after the user allows them (5.1.2(i)).
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { askAiConsent, hasAiConsent, resetAiConsentSession } from "../lib/aiConsent";
import { bridgeStatus, setBridgeEnabled } from "../lib/mcpBridge";
import { AiConsentDialog } from "./AiConsentDialog";
import { FirstNotice, NOTICE_POINTS, noticeSeen } from "./FirstNotice";

beforeEach(() => {
  localStorage.clear();
  resetAiConsentSession();
});
afterEach(() => {
  cleanup();
  setBridgeEnabled(false, false);
  localStorage.clear();
  resetAiConsentSession();
});

describe("first-start notice", () => {
  it("shows the points without a backdrop, and Got it puts it away for good", async () => {
    let done = 0;
    expect(noticeSeen()).toBe(false);
    render(<FirstNotice onDone={() => done++} />);

    expect(screen.getAllByRole("listitem")).toHaveLength(NOTICE_POINTS.length);
    expect(document.querySelector(".modal-backdrop")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    await act(async () => void fireEvent.click(screen.getByText("Got it")));
    expect(done).toBe(1);
    expect(noticeSeen()).toBe(true);
  });

  it("opens the terms of use in About", async () => {
    let tab: unknown = null;
    const open = (event: Event) => (tab = (event as CustomEvent).detail);
    window.addEventListener("meercad:about", open);
    render(<FirstNotice onDone={() => undefined} />);

    await act(async () => void fireEvent.click(screen.getByText("Terms of use")));
    expect(tab).toBe("terms");
    expect(noticeSeen()).toBe(false);
    window.removeEventListener("meercad:about", open);
  });
});

describe("permission for assistants", () => {
  it("switches assistants on only once allowed", async () => {
    render(<AiConsentDialog />);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    await act(async () => askAiConsent(true));
    expect(screen.getByRole("alertdialog").textContent).toMatch(/Anthropic/);

    await act(async () => void fireEvent.click(screen.getByText("Allow")));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(hasAiConsent()).toBe(true);
    expect(bridgeStatus()).not.toBe("off");
  });

  it("declined: nothing allowed, and an assistant's next request does not ask again", async () => {
    render(<AiConsentDialog />);

    await act(async () => askAiConsent());
    await act(async () => void fireEvent.click(screen.getByText("Don't allow")));
    expect(hasAiConsent()).toBe(false);

    await act(async () => askAiConsent());
    expect(screen.queryByRole("alertdialog")).toBeNull();

    // Switching assistants on asks again.
    await act(async () => askAiConsent(true));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
  });
});
