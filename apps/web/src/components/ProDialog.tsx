/**
 * The meerCAD Pro offer: opens when the free designs are used up, or from Settings. The three products
 * with the App Store's own prices, restoring purchases, and what Apple asks every subscription offer to say.
 */
import { Check, Sparkles, X } from "lucide-react";
import { useEffect } from "react";
import { t } from "../lib/i18n";
import { buyPro, closePro, openPro, proUnlocked, restorePro, usePro, type ProProduct } from "../lib/pro";
import { FREE_DESIGNS, PRO_PRODUCTS, type ProKind } from "../lib/proLimit";
import { toast } from "../store";

const KINDS = Object.keys(PRO_PRODUCTS) as ProKind[];

const PERIOD: Record<ProKind, string> = {
  monthly: "per month",
  yearly: "per year",
  lifetime: "once, for good",
};

const TITLE: Record<ProKind, string> = {
  monthly: "Monthly",
  yearly: "Yearly",
  lifetime: "Lifetime",
};

const about = (tab: "terms" | "privacy") =>
  window.dispatchEvent(new CustomEvent("meercad:about", { detail: tab }));

async function buy(kind: ProKind): Promise<void> {
  try {
    const result = await buyPro(kind);

    if (result === "purchased" && proUnlocked()) {
      toast(t("Thank you! meerCAD Pro is on: make as many designs as you like."));
      closePro();
    } else if (result === "pending") {
      toast(t("The purchase is waiting for approval. meerCAD Pro switches on as soon as it is approved."));
    }
  } catch (error) {
    toast(t("The purchase did not go through: {error}", { error: (error as Error).message }), "error");
  }
}

async function restore(): Promise<void> {
  try {
    if (await restorePro()) {
      toast(t("meerCAD Pro is restored."));
      closePro();
    } else {
      toast(t("No meerCAD Pro purchase was found for this Apple Account."), "info");
    }
  } catch (error) {
    toast(t("Could not restore purchases: {error}", { error: (error as Error).message }), "error");
  }
}

export function ProDialog() {
  const { dialog, products, busy } = usePro();
  const unlocked = usePro(proUnlocked);

  useEffect(() => {
    if (!dialog) return;

    const onKey = (event: KeyboardEvent) => event.key === "Escape" && closePro();
    window.addEventListener("keydown", onKey);

    return () => window.removeEventListener("keydown", onKey);
  }, [dialog]);

  if (!dialog) return null;

  const byKind = (kind: ProKind): ProProduct | undefined => products.find((p) => p.id === PRO_PRODUCTS[kind]);

  return (
    <div className="modal-backdrop" onPointerDown={closePro}>
      <div
        className="modal settings pro"
        role="dialog"
        aria-label={t("meerCAD Pro")}
        onPointerDown={(event) => event.stopPropagation()}
      >
        <header className="settings-head">
          <h2>
            <Sparkles /> {t("meerCAD Pro")}
          </h2>
          <button className="icon-btn" onClick={closePro} title={t("Close (Esc)")}>
            <X />
          </button>
        </header>

        <section>
          <p>
            {unlocked
              ? t("meerCAD Pro is on. Thank you for supporting meerCAD!")
              : dialog === "limit"
                ? t("Your {n} free designs are made. With meerCAD Pro you make as many as you like.", {
                    n: FREE_DESIGNS,
                  })
                : t("{n} own designs are free. meerCAD Pro makes as many as you like.", { n: FREE_DESIGNS })}
          </p>
          <ul className="pro-points">
            <li>
              <Check /> {t("Unlimited own designs")}
            </li>
            <li>
              <Check /> {t("One purchase for iPhone, iPad and Mac")}
            </li>
            <li>
              <Check />{" "}
              {t("Your designs stay yours: without Pro they all stay open, editable and exportable")}
            </li>
          </ul>
        </section>

        {!unlocked && (
          <section className="pro-plans">
            {products.length ? (
              KINDS.map((kind) => {
                const product = byKind(kind);

                if (!product) return null;

                return (
                  <button
                    key={kind}
                    className={`pro-plan${kind === "yearly" ? " best" : ""}`}
                    disabled={busy}
                    onClick={() => void buy(kind)}
                  >
                    <strong>{t(TITLE[kind])}</strong>
                    <span className="price">{product.price}</span>
                    <span className="muted">{t(PERIOD[kind])}</span>
                    {product.trialDays ? (
                      <span className="trial">{t("{n} days free", { n: product.trialDays })}</span>
                    ) : null}
                  </button>
                );
              })
            ) : (
              <p className="muted">
                {t("The prices could not be loaded. Check the internet connection.")}{" "}
                <button className="btn" onClick={() => openPro(dialog)}>
                  {t("Try again")}
                </button>
              </p>
            )}
          </section>
        )}

        <section>
          <div className="pro-actions">
            <button className="btn" disabled={busy} onClick={() => void restore()}>
              {t("Restore purchases")}
            </button>
          </div>
          <p className="muted pro-fine">
            {t(
              "Payment is charged to your Apple Account. A subscription renews automatically unless it is cancelled at least 24 hours before the end of the period; manage or cancel it in your Apple Account settings. Lifetime is a one-time purchase.",
            )}{" "}
            <button className="link" onClick={() => about("terms")}>
              {t("tab::Terms")}
            </button>{" "}
            ·{" "}
            <button className="link" onClick={() => about("privacy")}>
              {t("Privacy")}
            </button>
          </p>
        </section>
      </div>
    </div>
  );
}
