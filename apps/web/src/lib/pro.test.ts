/**
 * meerCAD Pro in the app (pro.ts): no store means no limit; in the App Store builds two own designs are
 * free, examples do not count, and a purchase (here, on another device, or restored) lifts the limit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Active = { active: string[] };

const shell = vi.hoisted(() => ({
  native: false,
  desktop: null as null | Record<string, unknown>,
  projects: [] as { id: string; name: string }[],
  listen: null as null | ((data: Active) => void),
  ios: {} as Record<string, (...args: never[]) => unknown>,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => shell.native },
  registerPlugin: () =>
    new Proxy(
      {},
      {
        get: (_target, key: string) => (arg: unknown, fn?: (data: Active) => void) => {
          if (key === "addListener") {
            shell.listen = fn!;

            return Promise.resolve({});
          }

          return (shell.ios[key] as (arg: unknown) => unknown)(arg);
        },
      },
    ),
}));
vi.mock("./persistence", () => ({
  get desktop() {
    return shell.desktop;
  },
  isTestProject: (id: string) => id.startsWith(".tests/"),
  listProjects: async () => shell.projects,
}));
vi.mock("./examples", () => ({ EXAMPLES: [{ name: "Gear pair" }] }));

const MONTHLY = "app.meercad.pro.monthly";
const PRODUCTS = [
  { id: "app.meercad.pro.lifetime", name: "Lifetime", price: "89,00 €", kind: "lifetime" },
  { id: MONTHLY, name: "Monthly", price: "4,90 €", kind: "subscription", trialDays: 7 },
];

function iosStore(active: string[] = []) {
  shell.native = true;
  shell.ios = {
    entitlements: async () => ({ active }),
    products: async () => ({ products: PRODUCTS }),
    purchase: async () => ({ result: "purchased", active: [MONTHLY] }),
    restore: async () => ({ active: [] }),
    manage: vi.fn(async () => undefined),
  };
}

async function fresh() {
  vi.resetModules();

  return import("./pro");
}

beforeEach(() => {
  shell.native = false;
  shell.desktop = null;
  shell.projects = [];
  shell.listen = null;
});

describe("without a store", () => {
  it("limits nothing: the web app, development and the Mac test builds", async () => {
    shell.projects = [
      { id: "a", name: "A" },
      { id: "b", name: "B" },
      { id: "c", name: "C" },
    ];

    const pro = await fresh();
    expect(await pro.mayCreateDesign()).toBe(true);
    expect(pro.usePro.getState().store).toBe(false);
    expect(await pro.buyPro("monthly")).toBeNull();
    expect(await pro.restorePro()).toBe(false);
    await pro.manageSubscription();
  });

  it("limits nothing in a Mac build whose main process has no store", async () => {
    shell.desktop = { store: { entitlements: async () => null }, on: vi.fn() };

    const pro = await fresh();
    expect(await pro.mayCreateDesign()).toBe(true);
    expect(pro.usePro.getState().store).toBe(false);
  });

  it("limits nothing when an older shell cannot answer", async () => {
    shell.native = true;
    shell.ios = {
      entitlements: async () => {
        throw new Error("not implemented");
      },
    };

    const pro = await fresh();
    expect(await pro.mayCreateDesign()).toBe(true);
  });
});

describe("in the App Store builds", () => {
  it("gives two own designs free; examples and test projects do not count", async () => {
    iosStore();
    shell.projects = [
      { id: "a", name: "Bracket" },
      { id: "b", name: "Gear pair 2" },
      { id: ".tests/x", name: "Test" },
    ];

    const pro = await fresh();
    expect(await pro.mayCreateDesign()).toBe(true);

    shell.projects.push({ id: "c", name: "Hook" });
    expect(await pro.ownDesignCount()).toBe(2);
    expect(await pro.mayCreateDesign()).toBe(false);
  });

  it("lifts the limit once bought, and the products come sorted month, year, lifetime", async () => {
    iosStore();
    shell.projects = [
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ];

    const pro = await fresh();
    expect(await pro.mayCreateDesign()).toBe(false);

    pro.openPro("limit");
    await vi.waitFor(() => expect(pro.usePro.getState().products).toHaveLength(2));
    expect(pro.usePro.getState().dialog).toBe("limit");
    expect(pro.usePro.getState().products.map((p) => p.id)[0]).toBe(MONTHLY);

    expect(await pro.buyPro("monthly")).toBe("purchased");
    expect(pro.proUnlocked()).toBe(true);
    expect(await pro.mayCreateDesign()).toBe(true);

    await pro.manageSubscription();
    expect(shell.ios["manage"]).toHaveBeenCalled();
    pro.closePro();
    expect(pro.usePro.getState().dialog).toBeNull();
  });

  it("follows purchases made elsewhere and refunds", async () => {
    iosStore([MONTHLY]);

    const pro = await fresh();
    await pro.detectPro();
    expect(pro.proUnlocked()).toBe(true);

    shell.listen!({ active: [] });
    expect(pro.proUnlocked()).toBe(false);
    shell.listen!({ active: ["app.meercad.pro.lifetime"] });
    expect(pro.proUnlocked()).toBe(true);
  });

  it("restores, and says when nothing was bought", async () => {
    iosStore();

    const pro = await fresh();
    await pro.detectPro();
    expect(await pro.restorePro()).toBe(false);

    shell.ios["restore"] = async () => ({ active: ["app.meercad.pro.yearly"] });
    expect(await pro.restorePro()).toBe(true);
    expect(pro.usePro.getState().busy).toBe(false);
  });

  it("keeps the prices empty offline, and lets a new design through when the list cannot be read", async () => {
    iosStore();

    shell.ios["products"] = async () => {
      throw new Error("offline");
    };

    const pro = await fresh();
    await pro.detectPro();
    pro.openPro();
    await Promise.resolve();
    expect(pro.usePro.getState().products).toEqual([]);

    const persistence = await import("./persistence");
    vi.spyOn(persistence, "listProjects").mockRejectedValueOnce(new Error("disk"));
    expect(await pro.mayCreateDesign()).toBe(true);
  });

  it("buys and restores through the Mac App Store build's main process", async () => {
    let changed: ((data: Active) => void) | null = null;
    shell.desktop = {
      on: (_channel: string, fn: (data: Active) => void) => (changed = fn),
      store: {
        entitlements: async () => ({ active: [] }),
        products: async () => ({ products: PRODUCTS }),
        purchase: async () => ({ result: "cancelled", active: [] }),
        restore: async () => null,
        manage: vi.fn(async () => undefined),
      },
    };

    const pro = await fresh();
    await pro.detectPro();
    expect(pro.usePro.getState().store).toBe(true);
    expect(await pro.buyPro("yearly")).toBe("cancelled");
    await expect(pro.restorePro()).rejects.toThrow("no App Store");
    expect(pro.usePro.getState().busy).toBe(false);

    changed!({ active: [MONTHLY] });
    expect(pro.proUnlocked()).toBe(true);
    await pro.manageSubscription();

    pro.resetPro();
    expect(pro.usePro.getState().store).toBe(false);
  });
});
