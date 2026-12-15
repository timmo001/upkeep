/**
 * Real-world end-to-end dashboard tests for Upkeep.
 * Runs the compiled `dist/upkeep` server, a sandboxed `opencode2 serve` backed
 * by a local stub LLM, a throwaway Plannotator Inbox where involved, and real
 * headless Chromium at desktop and phone viewports.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Schema } from "effect";
import type { Page } from "playwright-core";
import { startRealHarness, type RealHarness } from "./Harness.ts";

/** Wait for a condition on a page without arbitrary sleeps. */
const waitForCondition = async (
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 15_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (await check()) return;

    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }

  throw new Error(`Timed out waiting for: ${label}`);
};

interface SessionTreeOption {
  readonly value: string;
  readonly label: string;
  readonly description?: string;
  readonly chip?: string;
  readonly chipTone?: string;
  readonly children?: ReadonlyArray<SessionTreeOption>;
}

const SessionTreeOptionSchema: Schema.Codec<SessionTreeOption> = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  chip: Schema.optionalKey(Schema.String),
  chipTone: Schema.optionalKey(Schema.String),
  children: Schema.optionalKey(
    Schema.Array(Schema.suspend(() => SessionTreeOptionSchema)),
  ),
});

const SessionTreeListSchema = Schema.Array(SessionTreeOptionSchema);

const readSessionTreeOptions = async (
  page: Page,
): Promise<ReadonlyArray<SessionTreeOption>> => {
  const list = page.locator('gw-option-list[label="Sessions and subagents"]');
  await list.waitFor({ state: "visible", timeout: 10_000 });

  const raw = await list.evaluate(
    (
      element: Element & {
        readonly options?: ReadonlyArray<SessionTreeOption>;
      },
    ) => (Array.isArray(element.options) ? element.options : []),
  );

  return Schema.decodeUnknownSync(SessionTreeListSchema)(raw);
};

const hasNestedChild = (
  roots: ReadonlyArray<SessionTreeOption>,
  parentId: string,
  childId: string,
): boolean => {
  const findNode = (
    items: ReadonlyArray<SessionTreeOption>,
    id: string,
  ): SessionTreeOption | undefined => {
    for (const item of items) {
      if (item.value === id) return item;

      if (item.children !== undefined) {
        const found = findNode(item.children, id);

        if (found !== undefined) return found;
      }
    }

    return undefined;
  };

  const parent = findNode(roots, parentId);

  if (parent === undefined || parent.children === undefined) return false;

  return findNode(parent.children, childId) !== undefined;
};

describe("Upkeep real-world dashboard", () => {
  let harness: RealHarness | undefined;

  beforeAll(async () => {
    harness = await startRealHarness();
  }, 45_000);

  afterAll(async () => {
    if (harness !== undefined) await harness.close();
  }, 20_000);

  const requireHarness = (): RealHarness => {
    if (harness === undefined) throw new Error("Real harness did not start");

    return harness;
  };

  test("chat with the general agent streams a reply on desktop and phone", async () => {
    const h = requireHarness();
    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      const composer = desktop.page.locator(
        'textarea[aria-label="Message the agent"]',
      );

      await composer.waitFor({ state: "visible", timeout: 15_000 });

      await composer.fill("Hello coordinator from desktop");
      await composer.press("Enter");

      await desktop.page
        .locator("article.message.user")
        .filter({ hasText: "Hello coordinator from desktop" })
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });

      await desktop.page
        .locator("article.message.assistant")
        .filter({ hasText: "Stub reply: Hello coordinator from desktop" })
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });

      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }

    const phone = await h.openPage({ viewport: "phone" });

    try {
      const composer = phone.page.locator(
        'textarea[aria-label="Message the agent"]',
      );

      await composer.waitFor({ state: "visible", timeout: 15_000 });

      await composer.fill("Hello from phone");
      await composer.press("Enter");

      await phone.page
        .locator("article.message.assistant")
        .filter({ hasText: "Stub reply: Hello from phone" })
        .first()
        .waitFor({ state: "visible", timeout: 15_000 });

      await phone.page.locator("gw-button.rail-toggle").click();
      await phone.page
        .locator('gw-sheet.rail-drawer section[aria-label="Tasks and workers"]')
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(phone.pageErrors).toEqual([]);
    } finally {
      await phone.close();
    }
  }, 30_000);

  test("coordinator task with linked worker opens in chat from task sheet and Sessions & subagents tree", async () => {
    const h = requireHarness();

    const coordinator = await h.createOpenCodeSession({
      title: "Coordinator: auth",
      agent: "coordinator",
    });

    await h.sendOpenCodePrompt(coordinator.id, "Coordinator ready");

    const worker = await h.createOpenCodeSession({
      title: "Worker: fix auth",
      metadata: { upkeep: { worker: true } },
    });

    await h.sendOpenCodePrompt(worker.id, "Worker auth check");

    const task = await h.createTask({
      title: "Fix login flow",
      state: "working",
      summary: "Investigating auth regression",
    });

    await h.linkTask(task.id, {
      kind: "session",
      ref: coordinator.id,
    });
    await h.linkTask(task.id, {
      kind: "session",
      ref: worker.id,
    });

    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      const railTask = desktop.page
        .locator("aside.rail-column li.task-item a")
        .filter({ hasText: "Fix login flow" })
        .first();

      await railTask.waitFor({ state: "visible", timeout: 15_000 });
      await railTask.click();

      const taskSheet = desktop.page.locator("gw-sheet.task");
      const foldToggle = taskSheet.locator("button.fold-toggle");

      await taskSheet
        .locator("ul.workers, button.fold-toggle")
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      if ((await foldToggle.count()) > 0) {
        await foldToggle.first().click();
      }

      const workerRow = taskSheet
        .locator("li.worker-row")
        .filter({ hasText: "Worker: fix auth" })
        .first();

      await workerRow.waitFor({ state: "visible", timeout: 10_000 });

      // Clicking "Open in chat" on the worker row must close the task sheet
      // and switch the active chat to the worker's conversation.
      await workerRow.locator('gw-button[label="Open in chat"]').click();

      await desktop.page
        .locator("article.message.assistant")
        .filter({ hasText: "Stub reply: Worker auth check" })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      const switcher = desktop.page.locator("button.session-switcher");

      await waitForCondition(
        "session switcher shows worker title",
        async () => {
          const text = (await switcher.textContent()) ?? "";

          return text.includes("Worker: fix auth");
        },
        10_000,
      );

      // Open the Sessions & subagents tree and confirm the worker is nested
      // under its coordinator session, then switch away and back via the tree.
      await switcher.click();

      const tree = await readSessionTreeOptions(desktop.page);

      expect(
        hasNestedChild(tree, coordinator.id, worker.id),
        `Expected worker ${worker.id} to be nested under coordinator ${coordinator.id} in Sessions & subagents tree, got: ${JSON.stringify(tree)}`,
      ).toBe(true);

      await desktop.page
        .locator('gw-option-list[label="Sessions and subagents"]')
        .getByText("Coordinator: auth", { exact: true })
        .first()
        .click();

      await desktop.page
        .locator("article.message.assistant")
        .filter({ hasText: "Stub reply: Coordinator ready" })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      await switcher.click();
      await desktop.page
        .locator('gw-option-list[label="Sessions and subagents"]')
        .getByText("Worker: fix auth", { exact: true })
        .first()
        .click();

      await desktop.page
        .locator("article.message.assistant")
        .filter({ hasText: "Stub reply: Worker auth check" })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }

    const phone = await h.openPage({ viewport: "phone" });

    try {
      await phone.page.locator("gw-button.rail-toggle").click();

      const drawerTask = phone.page
        .locator("gw-sheet.rail-drawer li.task-item a")
        .filter({ hasText: "Fix login flow" })
        .first();

      await drawerTask.waitFor({ state: "visible", timeout: 15_000 });
      await drawerTask.click();

      const phoneFold = phone.page.locator("gw-sheet.task button.fold-toggle");

      await phone.page
        .locator("gw-sheet.task ul.workers, gw-sheet.task button.fold-toggle")
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      if ((await phoneFold.count()) > 0) {
        await phoneFold.first().click();
      }

      const workerRow = phone.page
        .locator("gw-sheet.task li.worker-row")
        .filter({ hasText: "Worker: fix auth" })
        .first();

      await workerRow.waitFor({ state: "visible", timeout: 10_000 });
      await workerRow.locator('gw-button[label="Open in chat"]').click();

      await phone.page
        .locator("article.message.assistant")
        .filter({ hasText: "Stub reply: Worker auth check" })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(phone.pageErrors).toEqual([]);
    } finally {
      await phone.close();
    }
  }, 45_000);

  test("session metadata and context pressure render on chat header, session tree, worker rows and details sheet", async () => {
    const h = requireHarness();

    const coordinator = await h.createOpenCodeSession({
      title: "Coordinator: metadata",
      agent: "coordinator",
    });

    await h.sendOpenCodePrompt(coordinator.id, "Check metadata baseline");

    const worker = await h.createOpenCodeSession({
      title: "Worker: high context",
      metadata: { upkeep: { worker: true } },
    });

    await h.sendOpenCodePrompt(worker.id, "Run HIGH_CONTEXT check");

    const task = await h.createTask({
      title: "Verify session metadata",
      state: "working",
      summary: "Confirm context pressure and details across views",
    });

    await h.linkTask(task.id, { kind: "session", ref: coordinator.id });
    await h.linkTask(task.id, { kind: "session", ref: worker.id });

    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      const railTask = desktop.page
        .locator("aside.rail-column li.task-item a")
        .filter({ hasText: "Verify session metadata" })
        .first();

      await railTask.waitFor({ state: "visible", timeout: 15_000 });
      await railTask.click();

      const taskSheet = desktop.page.locator("gw-sheet.task");
      const foldToggle = taskSheet.locator("button.fold-toggle");

      await taskSheet
        .locator("ul.workers, button.fold-toggle")
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      if ((await foldToggle.count()) > 0) await foldToggle.first().click();

      const workerRow = taskSheet
        .locator("li.worker-row")
        .filter({ hasText: "Worker: high context" })
        .first();

      await workerRow.waitFor({ state: "visible", timeout: 10_000 });

      const workerChip = workerRow.locator("gw-chip.worker-context-chip");

      await workerChip.waitFor({ state: "visible", timeout: 10_000 });
      expect((await workerChip.textContent())?.trim()).toBe("78%");
      expect(await workerChip.getAttribute("tone")).toBe("warning");
      expect((await workerRow.textContent()) ?? "").toContain("Test Model");

      // Expand inline worker details and verify meter + copyable ID/directory.
      await workerRow.locator('gw-button[label="Session details"]').click();

      const workerDetails = workerRow.locator(".worker-details");

      await workerDetails.waitFor({ state: "visible", timeout: 10_000 });
      expect(await workerDetails.locator("gw-meter").count()).toBe(1);
      expect((await workerDetails.textContent()) ?? "").toContain(worker.id);
      expect(
        await workerDetails
          .locator('gw-button[label="Copy session ID"]')
          .count(),
      ).toBe(1);
      expect(
        await workerDetails
          .locator('gw-button[label="Copy directory"]')
          .count(),
      ).toBe(1);

      // Open the worker in chat and verify the header metadata chip + details sheet.
      await workerRow.locator('gw-button[label="Open in chat"]').click();

      const headerTrigger = desktop.page.locator("button.session-meta-trigger");

      await headerTrigger.waitFor({ state: "visible", timeout: 10_000 });
      await waitForCondition(
        "chat header shows 78% warning chip and Test Model",
        async () => {
          const chip = headerTrigger.locator("gw-chip.session-context-chip");
          const text = (await chip.textContent())?.trim() ?? "";
          const tone = await chip.getAttribute("tone");
          const full = (await headerTrigger.textContent()) ?? "";

          return (
            text === "78%" && tone === "warning" && full.includes("Test Model")
          );
        },
        10_000,
      );

      await headerTrigger.click();

      const detailsSheet = desktop.page.locator(
        "upkeep-session-details gw-sheet",
      );

      await detailsSheet
        .locator(".session-meta-panel")
        .waitFor({ state: "visible", timeout: 10_000 });
      expect(await detailsSheet.locator("gw-meter").count()).toBe(1);

      const sheetText = (await detailsSheet.textContent()) ?? "";

      expect(sheetText).toContain("Test Model");
      expect(sheetText).toContain(worker.id);
      expect(sheetText).toContain("Verify session metadata");

      await desktop.page.keyboard.press("Escape");

      // Open Sessions & subagents tree and verify context % & warning tone on the tree row.
      await desktop.page.locator("button.session-switcher").click();

      const tree = await readSessionTreeOptions(desktop.page);

      const findOption = (
        items: ReadonlyArray<SessionTreeOption>,
        id: string,
      ): SessionTreeOption | undefined => {
        for (const item of items) {
          if (item.value === id) return item;

          if (item.children !== undefined) {
            const nested = findOption(item.children, id);

            if (nested !== undefined) return nested;
          }
        }

        return undefined;
      };

      const workerOpt = findOption(tree, worker.id);

      expect(workerOpt).toBeDefined();
      expect(workerOpt?.chip).toBe("78%");
      expect(workerOpt?.chipTone).toBe("warning");
      expect(workerOpt?.description ?? "").toContain("Test Model");

      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }

    const phone = await h.openPage({ viewport: "phone" });

    try {
      const trigger = phone.page.locator("button.session-meta-trigger");

      await trigger.waitFor({ state: "visible", timeout: 15_000 });
      await trigger.click();

      const sheet = phone.page.locator("upkeep-session-details gw-sheet");

      await sheet
        .locator(".session-meta-panel")
        .waitFor({ state: "visible", timeout: 10_000 });
      expect(await sheet.locator("gw-meter").count()).toBe(1);
      expect(phone.pageErrors).toEqual([]);
    } finally {
      await phone.close();
    }
  }, 45_000);

  test("changing a task's state persists and updates the rail filter", async () => {
    const h = requireHarness();

    const task = await h.createTask({
      title: "Ship release notes",
      state: "working",
      summary: "Drafting changelog",
    });

    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      const rail = desktop.page.locator("aside.rail-column");

      const taskLink = rail
        .locator("li.task-item a")
        .filter({ hasText: "Ship release notes" })
        .first();

      await taskLink.waitFor({ state: "visible", timeout: 15_000 });
      await taskLink.click();

      const taskSheet = desktop.page.locator("gw-sheet.task");
      const segmented = taskSheet.locator('gw-segmented[label="State"]');

      await segmented.waitFor({ state: "visible", timeout: 10_000 });

      await segmented.locator('input[type="radio"][value="needs-you"]').click();

      await waitForCondition("task state persisted as needs-you", async () => {
        const updated = await h.getTask(task.id);

        return updated.state === "needs-you";
      });

      await segmented.locator('input[type="radio"][value="done"]').click();

      await waitForCondition("task state persisted as done", async () => {
        const updated = await h.getTask(task.id);

        return updated.state === "done";
      });

      // Done task leaves the default open-only list and reappears under All.
      await desktop.page.keyboard.press("Escape");

      await waitForCondition("done task hidden from open list", async () => {
        const count = await rail
          .locator("li.task-item a")
          .filter({ hasText: "Ship release notes" })
          .count();

        return count === 0;
      });

      await rail
        .locator('section[aria-label="Tasks and workers"] gw-button')
        .filter({ hasText: /^All \(/ })
        .first()
        .click();

      await rail
        .locator("li.task-item a")
        .filter({ hasText: "Ship release notes" })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }
  }, 30_000);

  test("links from the page open as tabs inside the app and close again", async () => {
    const h = requireHarness();
    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      const origin = new URL(desktop.page.url()).origin;

      await desktop.page.evaluate((base) => {
        for (const [id, href] of [
          ["framed", `${base}/api/health`],
          ["github", "https://github.com/timmo001/upkeep/issues/122"],
        ] as const) {
          const link = document.createElement("a");

          link.id = id;
          link.href = href;
          link.target = "_blank";
          link.textContent = id;
          document.body.append(link);
        }
      }, origin);

      const opened = desktop.page.context().pages().length;

      await desktop.page.locator("a#framed").dispatchEvent("click");
      await desktop.page.locator("a#github").dispatchEvent("click");

      const tabs = desktop.page.locator("gw-sheet.links upkeep-link-tabs");

      await tabs
        .locator('[role="tab"]')
        .nth(1)
        .waitFor({ state: "visible", timeout: 10_000 });
      await tabs
        .getByText("timmo001/upkeep#122", { exact: false })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(desktop.page.context().pages().length).toBe(opened);

      await tabs
        .locator('gw-button[label="Close timmo001/upkeep#122"]')
        .click();

      await waitForCondition(
        "closed tab to go",
        async () => (await tabs.locator('[role="tab"]').count()) === 1,
      );

      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }
  }, 30_000);

  test("opening the Issues launcher works on desktop and phone", async () => {
    const h = requireHarness();
    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      await desktop.page.locator('.chat-bar gw-button[label="Issues"]').click();

      const issuesSheet = desktop.page.locator("gw-sheet.issues");

      await issuesSheet
        .locator('gw-select[label="Repository"]')
        .waitFor({ state: "visible", timeout: 10_000 });
      await issuesSheet
        .locator('gw-empty-state[heading="No open issues"]')
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }

    const phone = await h.openPage({ viewport: "phone" });

    try {
      await phone.page.locator("gw-button.rail-toggle").click();
      await phone.page
        .locator('gw-sheet.rail-drawer section[aria-label="Upkeep status"]')
        .getByText("Issues", { exact: true })
        .first()
        .click();

      await phone.page
        .locator('gw-sheet.issues gw-select[label="Repository"]')
        .waitFor({ state: "visible", timeout: 10_000 });

      expect(phone.pageErrors).toEqual([]);
    } finally {
      await phone.close();
    }
  }, 30_000);

  test("long streamed turn stays responsive with zero full chat reloads", async () => {
    const h = requireHarness();
    const desktop = await h.openPage({ viewport: "desktop" });

    try {
      const composer = desktop.page.locator(
        'textarea[aria-label="Message the agent"]',
      );

      await composer.waitFor({ state: "visible", timeout: 15_000 });

      let chatReloads = 0;

      desktop.page.on("request", (req) => {
        const pathname = new URL(req.url()).pathname;

        if (req.method() === "GET" && pathname === "/api/chat")
          chatReloads += 1;
      });

      await desktop.page.evaluate(() => {
        const durations: Array<number> = [];

        document.documentElement.dataset["e2eLongTasks"] = "[]";

        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) durations.push(entry.duration);

          document.documentElement.dataset["e2eLongTasks"] =
            JSON.stringify(durations);
        });

        observer.observe({ type: "longtask", buffered: false });
      });

      await composer.fill("STREAM_LONG responsiveness check");
      await composer.press("Enter");

      await desktop.page
        .locator("article.message.assistant")
        .filter({ hasText: "STREAM_LONG_DONE" })
        .first()
        .waitFor({ state: "visible", timeout: 20_000 });

      const metrics = await desktop.page.evaluate(() => {
        const raw = document.documentElement.dataset["e2eLongTasks"] ?? "[]";
        const parsed: unknown = JSON.parse(raw);

        const tasks = Array.isArray(parsed)
          ? parsed.filter((value): value is number => Number.isFinite(value))
          : [];

        return {
          count: tasks.length,
          maxMs: tasks.length > 0 ? Math.max(...tasks) : 0,
        };
      });

      // Prompt delivery (`session.inbox.delivered`) may trigger at most one
      // coalesced reload; the 120 streamed deltas, part end and turn end must
      // trigger none.
      expect(chatReloads).toBeLessThanOrEqual(1);
      expect(metrics.maxMs).toBeLessThan(250);
      expect(desktop.pageErrors).toEqual([]);
    } finally {
      await desktop.close();
    }
  }, 30_000);
});

describe("Upkeep real-world Plannotator Inbox", () => {
  const hasPlannotator = Bun.which("plannotator") !== null;

  test.if(hasPlannotator)(
    "throwaway Plannotator Inbox starts isolated and serves threads to the server",
    async () => {
      const inboxHarness = await startRealHarness({ inbox: true });

      try {
        expect(inboxHarness.inboxUrl).not.toBeNull();

        const sent = await inboxHarness.sendInboxMessage({
          subject: "Sandbox Inbox check",
          body: "Checking throwaway Plannotator Inbox isolation.",
          thread: "sandbox-inbox-check",
        });

        expect(sent.thread_id).toBeTruthy();

        const threadData = await inboxHarness.readInboxThread(sent.thread_id);

        expect(threadData).toContain("Sandbox Inbox check");

        const desktop = await inboxHarness.openPage({ viewport: "desktop" });

        try {
          await desktop.page
            .locator(
              'aside.rail-column section[aria-label="Plannotator Inbox"]',
            )
            .waitFor({ state: "visible", timeout: 15_000 });

          expect(desktop.pageErrors).toEqual([]);
        } finally {
          await desktop.close();
        }
      } finally {
        await inboxHarness.close();
      }
    },
    45_000,
  );
});
