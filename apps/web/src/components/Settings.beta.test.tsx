/**
 * Settings → Beta (Settings.tsx): the section is missing in an App Store build, shown in a test
 * build only once a beta function exists.
 */
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useBeta } from "../lib/beta";
import { renderUi } from "../../test/ui";
import { Settings } from "./Settings";

async function openSettings() {
  renderUi(<Settings onShortcuts={() => undefined} />);
  await act(async () => void fireEvent.keyDown(window, { key: ",", metaKey: true }));
}

afterEach(() => {
  cleanup();
  useBeta.setState({ available: false, on: {} });
});

describe("beta section", () => {
  it("is not there in an App Store build", async () => {
    await openSettings();
    expect(screen.queryByText("Beta")).toBeNull();
  });

  it("is not there in a test build while no beta function exists", async () => {
    useBeta.setState({ available: true });
    await openSettings();
    expect(screen.queryByText("Beta")).toBeNull();
  });
});
