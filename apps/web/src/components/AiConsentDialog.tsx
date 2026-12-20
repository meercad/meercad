/**
 * Asks once whether AI assistants (MCP) may read and change the designs, and says where what they
 * read goes (App Review Guideline 5.1.2(i)). Opened by lib/aiConsent: when assistants are switched
 * on, or when an assistant asks for something before the user has answered. Declined, a request
 * does not ask again until the app starts anew; switching assistants on always asks.
 */
import { Plug } from "lucide-react";
import { useEffect, useState } from "react";
import { AI_CONSENT_EVENT, giveAiConsent } from "../lib/aiConsent";
import { lang, t } from "../lib/i18n";
import { setBridgeEnabled } from "../lib/mcpBridge";
import { assistantWindow } from "../lib/persistence";

/** Declined in this window: assistants' requests no longer bring the question up. */
let declined = false;

export function AiConsentDialog() {
  const [ask, setAsk] = useState<{ enable: boolean } | null>(null);

  useEffect(() => {
    // An assistant's own tab only exists once the user has allowed assistants.
    if (assistantWindow) return;

    const open = (event: Event) => {
      const enable = (event as CustomEvent<{ enable?: boolean } | undefined>).detail?.enable === true;
      if (!enable && declined) return;

      setAsk((a) => ({ enable: enable || !!a?.enable }));
    };

    window.addEventListener(AI_CONSENT_EVENT, open);

    return () => window.removeEventListener(AI_CONSENT_EVENT, open);
  }, []);

  useEffect(() => {
    if (!ask) return;

    const esc = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;

      event.stopPropagation();
      decline();
    };

    window.addEventListener("keydown", esc, true);

    return () => window.removeEventListener("keydown", esc, true);
  }, [ask]);

  if (!ask) return null;

  const allow = () => {
    giveAiConsent(lang);
    declined = false;
    if (ask.enable) setBridgeEnabled(true);

    setAsk(null);
  };

  function decline() {
    declined = true;
    setAsk(null);
  }

  return (
    <div className="modal-backdrop ask-backdrop" onPointerDown={decline}>
      <div
        className="ask ai-consent"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ai-consent-title"
        onPointerDown={(event) => event.stopPropagation()}
      >
        <h3 id="ai-consent-title">
          <Plug className="ficon" /> {t("Allow AI assistants?")}
        </h3>
        <p>
          {t(
            "An assistant you connect (e.g. Claude Desktop) can read and change your designs: sketches, dimensions, names, views and renders.",
          )}
        </p>
        <p>
          {t(
            "It sends what it reads to its provider (for Claude: Anthropic), under that provider's terms. meerCAD itself sends nothing.",
          )}
        </p>
        <p className="muted">
          {t(
            "AI can make mistakes: check what it builds. You can withdraw this any time by switching assistants off.",
          )}
        </p>
        <div className="ask-actions">
          <button className="btn" onClick={decline}>
            {t("Don't allow")}
          </button>
          <button className="btn primary" onClick={allow} autoFocus>
            {t("Allow")}
          </button>
        </div>
      </div>
    </div>
  );
}
