/**
 * The limit on new designs in the app (store.ts newProject, the assistant's new_project, the offer):
 * where meerCAD Pro is sold, two own designs are free, examples and the fit test always open, and a
 * third own design opens the offer instead.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it } from "vitest";
import { ProDialog } from "./components/ProDialog";
import { openFitTest } from "./lib/fit";
import { testCall } from "./lib/mcpBridge";
import { detectPro, usePro } from "./lib/pro";
import { newProject, useApp } from "./store";

const PRODUCTS = [
  { id: "app.meercad.pro.monthly", name: "Monthly", price: "4,90 €", kind: "subscription" as const },
  {
    id: "app.meercad.pro.yearly",
    name: "Yearly",
    price: "39,00 €",
    kind: "subscription" as const,
    trialDays: 7,
  },
  { id: "app.meercad.pro.lifetime", name: "Lifetime", price: "89,00 €", kind: "lifetime" as const },
];

beforeAll(async () => {
  await detectPro();
  // As in the App Store builds: a store, nothing bought yet.
  usePro.setState({ store: true, active: [], products: PRODUCTS });
});

describe("the free designs", () => {
  it("are two; the third own design opens the offer, examples and the fit test still open", async () => {
    expect(await newProject(undefined, "One")).toBe(true);
    expect(await newProject(undefined, "Two")).toBe(true);

    const second = useApp.getState().project!.id;

    expect(await newProject(undefined, "Three")).toBe(false);
    expect(useApp.getState().project!.id).toBe(second);
    expect(usePro.getState().dialog).toBe("limit");

    await openFitTest();
    expect(useApp.getState().project!.name).toBe("Fit test");
  });

  it("stop an assistant's new project with a clear answer", async () => {
    usePro.setState({ dialog: null });
    await expect(testCall("new_project", { name: "Four" })).rejects.toThrow(/2 free designs are used up/);
    expect(usePro.getState().dialog).toBe("limit");
  });

  it("are no limit with Pro", async () => {
    usePro.setState({ active: ["app.meercad.pro.lifetime"] });
    expect(await newProject(undefined, "Three")).toBe(true);
    usePro.setState({ active: [] });
  });
});

describe("the offer", () => {
  it("shows the three products with the store's prices, the trial, restore and the fine print", () => {
    usePro.setState({ dialog: "limit" });
    render(<ProDialog />);

    expect(screen.getByText(/Your 2 free designs are made/)).toBeTruthy();
    expect(screen.getByText("4,90 €")).toBeTruthy();
    expect(screen.getByText("39,00 €")).toBeTruthy();
    expect(screen.getByText("89,00 €")).toBeTruthy();
    expect(screen.getByText("7 days free")).toBeTruthy();
    expect(screen.getByText("Restore purchases")).toBeTruthy();
    expect(screen.getByText(/renews automatically/)).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(usePro.getState().dialog).toBeNull();
  });

  it("asks to try again when the prices could not be loaded, and thanks once Pro is on", () => {
    cleanup();
    usePro.setState({ dialog: "settings", products: [] });

    const { rerender } = render(<ProDialog />);
    expect(screen.getByText(/prices could not be loaded/)).toBeTruthy();

    usePro.setState({ active: ["app.meercad.pro.monthly"] });
    rerender(<ProDialog />);
    expect(screen.getByText(/meerCAD Pro is on\. Thank you/)).toBeTruthy();
    expect(screen.queryByText("4,90 €")).toBeNull();
  });
});
