/**
 * First start: a card with what to know before printing parts from meerCAD, and the way to the terms
 * of use. It blocks nothing (no licence screen at launch: App Review Guideline 2.4.5(vi)); "Got it"
 * puts it away for good. The terms themselves are the App Store EULA and stay in About → Terms.
 */
import { Info } from "lucide-react";
import { t } from "../lib/i18n";
import { desktop } from "../lib/persistence";

/** What the card says (English; translated with t()). */
export const NOTICE_POINTS = [
  "meerCAD is a tool for hobby projects, not certified professional CAD.",
  "There is no guarantee that dimensions, calculations or exports are correct.",
  "Check dimensions, fits and strength yourself before you print or use a part.",
  "Do not use it for safety-critical, load-bearing or medical parts without your own expert check.",
  "AI assistants can make mistakes: check what they build.",
] as const;

const FLAG = "noticeSeen";
const KEY = `meercad.${FLAG}`;

/** Put away once on this Mac counts for every meerCAD on it; elsewhere this app's own storage. */
export const noticeSeen = (): boolean => {
  if (desktop?.shared?.initial[FLAG] === true) return true;

  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return true;
  }
};

function markSeen(): void {
  void desktop?.shared?.set(FLAG, true).catch(() => undefined);

  try {
    localStorage.setItem(KEY, "1");
  } catch {
    // shown again next start
  }
}

export function FirstNotice({ onDone }: { onDone: () => void }) {
  const done = () => {
    markSeen();
    onDone();
  };

  return (
    <section className="first-notice" role="region" aria-labelledby="first-notice-title">
      <h3 id="first-notice-title">
        <Info className="ficon" /> {t("Good to know")}
      </h3>
      <ul>
        {NOTICE_POINTS.map((p) => (
          <li key={p}>{t(p)}</li>
        ))}
      </ul>
      <p className="muted">{t("Using meerCAD means you agree to the terms of use.")}</p>
      <div className="ask-actions">
        <button
          className="btn"
          onClick={() => window.dispatchEvent(new CustomEvent("meercad:about", { detail: "terms" }))}
        >
          {t("Terms of use")}
        </button>
        <button className="btn primary" onClick={done}>
          {t("Got it")}
        </button>
      </div>
    </section>
  );
}
