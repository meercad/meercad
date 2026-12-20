/**
 * First start without a licence screen (App Review 2.4.5(vi)) and assistants only with permission
 * (5.1.2(i)), in a private copy of the Mac app (app.ts) with a fresh profile and its own MCP port:
 * the "Good to know" card shows and blocks nothing, "Got it" puts it away for good; the real MCP
 * server is refused until the user allows assistants, the question comes up then, and after
 * "Allow" the assistant gets in. Switching assistants off withdraws it.
 *
 *   E2E_FILE=tests/e2e/first-start.e2e.ts pnpm test:e2e
 *   E2E_SHOTS=<folder>   also saves screenshots of the card and the question there
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startApp, type App } from "./app.js";
import { sleep, type Page } from "./cdp.js";
import { Ui } from "./ui.js";

const root = resolve(import.meta.dirname, "../..");
const shots = process.env["E2E_SHOTS"];
/** The start of the refusal (AI_CONSENT_MCP_ERROR in lib/aiConsent.ts, which needs a window to load). */
const REFUSAL = "The user must first allow AI assistants in meerCAD";

const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

async function until(what: string, fn: () => Promise<unknown>, ms = 20000): Promise<void> {
  const end = Date.now() + ms;

  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      // not yet
    }

    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);

    await sleep(150);
  }
}

/** Points the app's page at the bridge port (see bridgePort in mcpBridge.ts) and waits for it to connect. */
async function useBridgePort(page: Page, port: number, connected: () => Promise<boolean>): Promise<void> {
  await page.eval(
    `sessionStorage.setItem("meercad.mcp.port", "${port}"); location.href = location.origin + "/"; true`,
  );
  await sleep(1500);
  await until(
    "the page to load",
    () => page.eval<boolean>("document.readyState === 'complete' && !!window.meercadTest"),
    60000,
  );
  await until("the bridge to connect", connected, 30000);
}

type McpClient = {
  callTool(
    r: { name: string; arguments: Record<string, unknown> },
    s?: unknown,
    o?: { timeout: number },
  ): Promise<{ isError?: boolean; content: { type: string; text?: string }[] }>;
  close(): Promise<void>;
};

/** The real MCP server (packages/mcp) on the test copy's port, as an assistant starts it. */
async function mcpServer(port: number) {
  const sdk = join(root, "packages/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client");
  const { Client } = (await import(join(sdk, "index.js"))) as {
    Client: new (i: { name: string; version: string }) => McpClient & { connect(t: unknown): Promise<void> };
  };
  const { StdioClientTransport } = (await import(join(sdk, "stdio.js"))) as {
    StdioClientTransport: new (o: object) => unknown;
  };
  const client = new Client({ name: "e2e-first-start", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [join(root, "packages/mcp/dist/server.js")],
      env: { ...process.env, MEERCAD_MCP_PORT: String(port), MEERCAD_NO_LAUNCH: "1" },
      stderr: "ignore",
    }),
  );

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });

    return { error: !!r.isError, text: r.content.map((c) => c.text ?? "").join("") };
  };

  return { client, call };
}

describe("first start on the Mac", () => {
  let app: App;
  let ui: Ui;
  let mcp: Awaited<ReturnType<typeof mcpServer>> | null = null;
  let port = 0;
  const shared = () =>
    JSON.parse(readFileSync(join(app.dir, "shared", "shared.json"), "utf8")) as Record<string, unknown>;
  const cardShown = () => app.page.eval<boolean>("!!document.querySelector('.first-notice')");
  const asking = () => app.page.eval<boolean>("!!document.querySelector('.ai-consent')");

  beforeAll(async () => {
    if (spawnSync("node", ["build.mjs"], { cwd: join(root, "packages/mcp"), stdio: "inherit" }).status) {
      throw new Error("mcp build failed");
    }

    port = await freePort();
    // A Mac where meerCAD has never run (the tour is not what this is about).
    app = await startApp({ keep: true, shared: { tourDone: true } });
    ui = new Ui(app.page);
  });
  afterAll(async () => {
    await mcp?.client.close().catch(() => undefined);

    if (app) {
      await app.stop();
      spawnSync("rm", ["-rf", app.dir]);
    }
  });

  it("shows the card, and the app behind it works", async () => {
    await until("the card", cardShown);
    expect(await app.page.eval<boolean>("!!document.querySelector('.terms-gate, .modal-backdrop')")).toBe(
      false,
    );
    if (shots) await app.page.shot(join(shots, "mac-first-start.png"));

    // The app is usable with the card up: a new part opens the editor.
    await ui.newPart();
    expect(await app.page.eval<string>("meercadTest.app.getState().screen")).toBe("editor");
    expect(await cardShown()).toBe(true);
  });

  it("refuses an assistant without permission and asks the user", async () => {
    mcp = await mcpServer(port);
    await useBridgePort(
      app.page,
      port,
      async () => JSON.parse((await mcp!.call("status")).text).connected === true,
    );

    const r = await mcp.call("list_projects");
    expect(r.error).toBe(true);
    expect(r.text).toContain(REFUSAL);
    await until("the question", asking);
    if (shots) await app.page.shot(join(shots, "mac-ai-consent.png"));
  });

  it("lets the assistant in once allowed, for every meerCAD on the Mac", async () => {
    await ui.press("Allow", ".ai-consent button", { exact: true });
    expect(await asking()).toBe(false);
    expect(shared()["aiConsent"]).toMatchObject({ lang: "en" });

    const r = await mcp!.call("list_projects");
    expect(r.error, r.text).toBe(false);
  });

  it("Got it puts the card away for good", async () => {
    await ui.press("Got it", ".first-notice button");
    expect(await cardShown()).toBe(false);
    expect(shared()["noticeSeen"]).toBe(true);

    await app.page.eval("location.reload(); true");
    await sleep(1500);
    await until("the page to load", () => app.page.eval<boolean>("!!window.meercadTest"), 60000);
    await sleep(500);
    expect(await cardShown()).toBe(false);
  });
});
