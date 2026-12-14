import { surfaceOf, web } from "@e2e-dev/web";
import type { E2EConfig } from "e2e";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { E2E_VISIT_FILE, meteredModel, readE2ESetup } from "./harness";

const { targetUrl, broker, model, journal, credentials } = readE2ESetup();
const host = new URL(targetUrl).host;

function fixtureBrowser() {
  const browser = broker
    ? web({ connect: { cdpEndpoint: () => broker } })
    : web();
  if (model.provider !== "google") return browser;
  // With --trace off a passed app.open has no screen in the report. Check
  // the live page after redirects, before the browser closes.
  const surface = surfaceOf(browser);
  const session = browser.session;
  const open = session?.open;
  if (!surface || !session || !open)
    throw new Error("Missing e2e web surface.");
  session.open = async (url, operation) => {
    await open(url, operation);
    if (URL.parse(surface.page().url())?.host === host)
      await writeFile(path.join(import.meta.dirname, E2E_VISIT_FILE), host);
  };
  return browser;
}

export default {
  targets: [
    {
      engine: fixtureBrowser(),
      app: { url: targetUrl },
    },
  ],
  video: "on",
  credentials,
  reporters: [
    "list",
    {
      name: "qa-bench",
      // A generated multi-viewport config may replace our engine but keep the reporters.
      async onRunFinished({ report, projectRoot }) {
        if (model.provider !== "google") return;
        for (const result of report.run.results) {
          for (const attempt of result.attempts) {
            if (
              attempt.steps.some(
                (step) =>
                  step.api === "app.open" &&
                  step.status === "passed" &&
                  step.screen?.location &&
                  URL.parse(step.screen.location)?.host === host,
              )
            ) {
              await writeFile(path.join(projectRoot, E2E_VISIT_FILE), host);
              return;
            }
          }
        }
      },
    },
  ],
  agents: {
    default: {
      model: meteredModel(model, journal),
      providerOptions:
        model.provider === "openai"
          ? { openai: { reasoningEffort: "medium" } }
          : model.provider === "google"
            ? { google: { thinkingConfig: { thinkingLevel: "medium" } } }
            : { anthropic: { effort: "medium" } },
    },
  },
} satisfies E2EConfig;
