/**
 * meerCAD Pro: how many own designs are free, which projects count, and which purchases unlock the rest.
 *
 * Free: two own designs, on every device together (the project list is shared through iCloud). Copies of
 * the examples and the fit test do not count, nor do the test runs' projects. Pro (a monthly or yearly
 * subscription, or the lifetime purchase) lifts the limit. Designs made before stay open and editable
 * either way: the limit only stops making a new one.
 */
export const FREE_DESIGNS = 2;

/** The App Store products, the same on the iPhone, iPad and Mac (one app record, see StoreCore.swift). */
export const PRO_PRODUCTS = {
  monthly: "app.meercad.pro.monthly",
  yearly: "app.meercad.pro.yearly",
  lifetime: "app.meercad.pro.lifetime",
} as const;

export type ProKind = keyof typeof PRO_PRODUCTS;

const PRO_IDS = new Set<string>(Object.values(PRO_PRODUCTS));

/** Whether any of the products in force is meerCAD Pro. */
export const isPro = (active: readonly string[]): boolean => active.some((id) => PRO_IDS.has(id));

/** A project's name without the number a second copy gets ("Flange 2", "Flange (2)"). */
const baseName = (name: string) =>
  name
    .trim()
    .replace(/\s*\(\d+\)$|\s+\d+$/, "")
    .toLowerCase();

/**
 * The projects that count as own designs: all but copies of an example (`exampleNames`, in every language
 * shown) and test projects.
 */
export function ownDesigns<P extends { id: string; name: string }>(
  projects: readonly P[],
  exampleNames: Iterable<string>,
  isTest: (id: string) => boolean = () => false,
): P[] {
  const examples = new Set([...exampleNames].map(baseName));

  return projects.filter((p) => !isTest(p.id) && !examples.has(baseName(p.name)));
}

/** Whether one more own design may be made: Pro, or fewer than the free ones so far. */
export const mayMakeDesign = (own: number, pro: boolean): boolean => pro || own < FREE_DESIGNS;
