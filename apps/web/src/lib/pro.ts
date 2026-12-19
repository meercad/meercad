/**
 * meerCAD Pro in the app: what the App Store says was bought, the paywall's state, and the check before
 * a new own design (see proLimit.ts for the rule itself).
 *
 * The purchases go through StoreKit 2: the iOS shell's Store plugin on the iPhone and iPad, the desktop
 * app's native store module in the Mac App Store build. Everywhere else (the web app, development, the
 * Mac test builds handed out directly) there is no store and so no limit.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { create } from "zustand";
import { EXAMPLES } from "./examples";
import { t } from "./i18n";
import { desktop, isTestProject, listProjects } from "./persistence";
import { isPro, mayMakeDesign, ownDesigns, PRO_PRODUCTS, type ProKind } from "./proLimit";

/** A product as the App Store offers it here, with the price in the buyer's currency. */
export interface ProProduct {
  id: string;
  name: string;
  price: string;
  kind: "subscription" | "lifetime";
  trialDays?: number;
}

export type PurchaseResult = "purchased" | "cancelled" | "pending";

/** The calls both shells answer the same way. */
interface StoreBackend {
  products(): Promise<{ products: ProProduct[] }>;
  entitlements(): Promise<{ active: string[] }>;
  purchase(id: string): Promise<{ result: PurchaseResult; active: string[] }>;
  restore(): Promise<{ active: string[] }>;
  manage(): Promise<void>;
  /** Purchases made or ended elsewhere (another device, Family Sharing, a refund). */
  listen(fn: (active: string[]) => void): void;
}

interface IosStore {
  products(): Promise<{ products: ProProduct[] }>;
  entitlements(): Promise<{ active: string[] }>;
  purchase(p: { id: string }): Promise<{ result: PurchaseResult; active: string[] }>;
  restore(): Promise<{ active: string[] }>;
  manage(): Promise<void>;
  addListener(event: "entitlements", fn: (data: { active: string[] }) => void): Promise<unknown>;
}

function iosBackend(): StoreBackend {
  const store = registerPlugin<IosStore>("Store");

  return {
    products: () => store.products(),
    entitlements: () => store.entitlements(),
    purchase: (id) => store.purchase({ id }),
    restore: () => store.restore(),
    manage: () => store.manage(),
    listen: (fn) => void store.addListener("entitlements", (data) => fn(data.active)),
  };
}

function macBackend(api: NonNullable<NonNullable<typeof desktop>["store"]>): StoreBackend {
  // Outside the Mac App Store build the main process answers null: no store there.
  const need = <T>(value: T | null): T => {
    if (value === null) throw new Error("no App Store in this build");

    return value;
  };

  return {
    products: async () => need(await api.products()),
    entitlements: async () => need(await api.entitlements()),
    purchase: async (id) => need(await api.purchase(id)),
    restore: async () => need(await api.restore()),
    manage: () => api.manage(),
    listen: (fn) => void desktop!.on("store", (data) => fn(data.active)),
  };
}

interface ProState {
  /** Whether this build sells Pro at all: without a store nothing is limited. */
  store: boolean;
  /** The products in force, as the App Store last said (verified, not expired or refunded). */
  active: string[];
  products: ProProduct[];
  /** The paywall: open, and why ("limit" when a new design was stopped). */
  dialog: null | "limit" | "settings";
  busy: boolean;
}

export const usePro = create<ProState>(() => ({
  store: false,
  active: [],
  products: [],
  dialog: null,
  busy: false,
}));

let backend: StoreBackend | null = null;
let started: Promise<void> | null = null;

/** Whether Pro is unlocked (or nothing is sold in this build). */
export const proUnlocked = (state: ProState = usePro.getState()): boolean =>
  !state.store || isPro(state.active);

/** Finds the store of this build, once at start, and what was bought there. */
export function detectPro(): Promise<void> {
  started ??= (async () => {
    try {
      if (desktop?.store && (await desktop.store.entitlements()) !== null) {
        backend = macBackend(desktop.store);
      } else if (!desktop && Capacitor.isNativePlatform()) {
        backend = iosBackend();
      }

      if (!backend) return;

      const { active } = await backend.entitlements();
      usePro.setState({ store: true, active });
      backend.listen((active) => usePro.setState({ active }));
      void loadProducts();
    } catch {
      // An older shell without the store calls: nothing is sold there, so nothing is limited.
      backend = null;
      usePro.setState({ store: false });
    }
  })();

  return started;
}

async function loadProducts(): Promise<void> {
  if (!backend || usePro.getState().products.length) return;

  try {
    const { products } = await backend.products();
    const order = Object.values(PRO_PRODUCTS) as string[];
    usePro.setState({ products: [...products].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)) });
  } catch {
    // offline: the paywall says the prices could not be loaded and offers to try again
  }
}

/** The names the examples' copies get, in English and in the language shown, plus the fit test. */
function exampleNames(): string[] {
  const names = [...EXAMPLES.map((example) => example.name), "Fit test"];

  return [...names, ...names.map((name) => t(name))];
}

/** How many own designs there are now (all devices together, through the shared project list). */
export async function ownDesignCount(): Promise<number> {
  return ownDesigns(await listProjects(), exampleNames(), isTestProject).length;
}

/** Whether a new own design may be made now: Pro, no store in this build, or still under the free ones. */
export async function mayCreateDesign(): Promise<boolean> {
  await detectPro();

  if (proUnlocked()) return true;

  try {
    return mayMakeDesign(await ownDesignCount(), false);
  } catch {
    // the project list could not be read: better a design too many than one stopped wrongly
    return true;
  }
}

/** Opens the paywall; `limit` when a new design was just stopped by it. */
export function openPro(reason: "limit" | "settings" = "settings"): void {
  usePro.setState({ dialog: reason });
  void loadProducts();
}

export const closePro = (): void => usePro.setState({ dialog: null });

/** Buys one of the products; the App Store shows its own sheet. */
export async function buyPro(kind: ProKind): Promise<PurchaseResult | null> {
  if (!backend) return null;

  usePro.setState({ busy: true });

  try {
    const { result, active } = await backend.purchase(PRO_PRODUCTS[kind]);
    usePro.setState({ active });

    return result;
  } finally {
    usePro.setState({ busy: false });
  }
}

/** Restores purchases made with the same Apple Account (a new device, a reinstall). */
export async function restorePro(): Promise<boolean> {
  if (!backend) return false;

  usePro.setState({ busy: true });

  try {
    const { active } = await backend.restore();
    usePro.setState({ active });

    return isPro(active);
  } finally {
    usePro.setState({ busy: false });
  }
}

/** The App Store's own page to change or cancel the subscription. */
export function manageSubscription(): Promise<void> {
  return backend ? backend.manage() : Promise.resolve();
}

/** For the tests: forget the store found at start. */
export function resetPro(): void {
  backend = null;
  started = null;
  usePro.setState({ store: false, active: [], products: [], dialog: null, busy: false });
}
