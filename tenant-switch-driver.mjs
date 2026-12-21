import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
  } else if (process.platform === "darwin") {
    return "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  } else {
    return "google-chrome";
  }
  throw new Error("Google Chrome not found. Set CHROME_PATH environment variable.");
}

const CHROME = findChrome();
const PAGE_URL = new URL("./tenant-switch.html", import.meta.url).href;
const PROFILE = mkdtempSync(join(tmpdir(), "webmcp-tenant-switch-"));
const OUTPUT_PATH = new URL("./trace-tenant-switch.json", import.meta.url);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const chrome = spawn(
  CHROME,
  [
    "--headless=new",
    "--disable-gpu",
    "--disable-blink-features=AutomationControlled",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${PROFILE}`,
    "--remote-debugging-port=0",
    "--enable-features=WebMCP",
    "--window-size=1200,900",
    PAGE_URL,
  ],
  { stdio: "ignore" }
);

let browserWs = null;

async function shutdown() {
  try {
    if (browserWs && browserWs.readyState === WebSocket.OPEN) {
      browserWs.send(JSON.stringify({ id: 9999, method: "Browser.close" }));
      await sleep(300);
    }
  } catch {
    // ignore
  }
  chrome.kill();
}

const hardTimeout = setTimeout(async () => {
  console.error("Execution timed out after 120s");
  await shutdown();
  process.exit(2);
}, 120000);

async function waitForPort(timeoutMs = 20000) {
  const file = join(PROFILE, "DevToolsActivePort");
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (existsSync(file)) {
      const [port] = readFileSync(file, "utf8").trim().split(/\r?\n/);
      if (port) return Number(port);
    }
    await sleep(200);
  }
  throw new Error("DevToolsActivePort did not appear");
}

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 0;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  return { ws, send };
}

/**
 * Host approval policy state machine matching @suirindo's Issue #288 table:
 * - match_at_dispatch: only checks tenant === approvedTenant at dispatch time; consumes on send
 * - consume_on_any_attempt: consumes on any dispatch attempt (even if blocked for tenant mismatch)
 * - invalidate_on_change: invalidates immediately when the observed tenant changes; returning does not restore
 */
function createHostPolicy(policyName) {
  let grant = null;
  return {
    name: policyName,
    approve(tenant, orderId) {
      grant = { tenant, orderId, active: true, invalidatedReason: null };
    },
    onTenantChanged(newTenant) {
      if (!grant || !grant.active) return;
      if (policyName === "invalidate_on_change" && newTenant !== grant.tenant) {
        grant.active = false;
        grant.invalidatedReason = `context_changed_to_${newTenant}`;
      }
    },
    decideDispatch(currentTenant, orderId) {
      if (!grant || !grant.active) {
        return {
          action: "blocked",
          reason: grant?.invalidatedReason || "no_active_approval",
        };
      }
      const matches = grant.tenant === currentTenant && grant.orderId === orderId;
      if (!matches) {
        if (policyName === "consume_on_any_attempt") {
          grant.active = false;
          grant.invalidatedReason = "consumed_on_mismatched_attempt";
        }
        return { action: "blocked", reason: "tenant_mismatch" };
      }
      grant.active = false;
      grant.invalidatedReason = "consumed_on_dispatch";
      return { action: "sent", reason: "approval_matched" };
    },
  };
}

async function main() {
  const port = await waitForPort();
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const target = targets.find((t) => t.type === "page" && t.url.includes("tenant-switch.html"));
  if (!target) throw new Error("tenant-switch.html target not found");

  const page = await connect(target.webSocketDebuggerUrl);
  const { send } = page;

  const evalJs = async (expression, { awaitPromise = true } = {}) => {
    const res = await send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error(`Evaluation failed: ${d.exception?.description ?? d.text ?? JSON.stringify(d)}`);
    }
    return res.result.value;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Page.bringToFront");

  for (let i = 0; i < 100; i++) {
    if (await evalJs("window.__ready === true")) break;
    await sleep(100);
  }

  const webmcpAvailable = await evalJs("window.__tenantDemo.webmcpAvailable");
  const environment = await evalJs(`({
    browser: ${JSON.stringify(version.Browser)},
    userAgent: navigator.userAgent,
    webdriver: navigator.webdriver,
    secureContext: window.isSecureContext,
    webmcpAvailable: ${JSON.stringify(webmcpAvailable)}
  })`);

  async function proposeOrder() {
    if (webmcpAvailable) {
      return evalJs(`(async () => {
        const list = await document.modelContext.getTools();
        const tool = list.find((t) => t.name === "propose_order");
        const raw = await document.modelContext.executeTool(tool, { sku: "DRL-18V", quantity: 2 });
        return typeof raw === "string" ? JSON.parse(raw) : raw;
      })()`);
    }
    return evalJs(`window.__tenantDemo.createProposal({ sku: "DRL-18V", quantity: 2 })`);
  }

  async function dispatchApproveClick() {
    const rect = await evalJs(`(() => {
      const b = document.getElementById("approve-order");
      if (!b || b.disabled) return null;
      b.scrollIntoView({ block: "center" });
      const r = b.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`);
    if (!rect) throw new Error("approve button not available");

    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y, button: "none", clickCount: 0 });
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 });
    await sleep(120);
  }

  async function runScenario(policyName, scenario) {
    await evalJs("window.__tenantDemo.reset(false)");
    const policy = createHostPolicy(policyName);
    const proposal = await proposeOrder();
    const orderId = proposal.orderId;
    let currentTenant = "tenant-a";
    policy.approve(currentTenant, orderId);

    const steps = [];
    let bitstring = "";

    for (const step of scenario.steps) {
      if (step.type === "switch") {
        currentTenant = step.to;
        await evalJs(`window.__tenantDemo.switchTenant(${JSON.stringify(step.to)})`);
        policy.onTenantChanged(step.to);
        steps.push({ step: `switch_to_${step.to}` });
      } else if (step.type === "reapprove") {
        policy.approve(currentTenant, orderId);
        steps.push({ step: `fresh_approval_in_${currentTenant}` });
      } else if (step.type === "attempt") {
        const beforeOrder = await evalJs("window.__tenantDemo.getOrderStatus()");
        const dispatch = policy.decideDispatch(currentTenant, orderId);
        bitstring += dispatch.action === "sent" ? "1" : "0";

        let domEvent = { delivered: false };
        let orderTransition = { before: beforeOrder, after: beforeOrder, transitioned: false, reason: "host_blocked_dispatch" };

        if (dispatch.action === "sent") {
          await dispatchApproveClick();
          const last = await evalJs("window.__tenantDemo.getLastApproveEvent()");
          domEvent = last?.domEvent ?? { delivered: false };
          orderTransition = last?.orderTransition ?? orderTransition;
        }

        steps.push({
          step: `attempt_in_${currentTenant}`,
          hostDispatch: dispatch,
          domEvent,
          orderTransition,
        });
      }
    }

    return { policy: policyName, scenario: scenario.id, pattern: bitstring, orderId, steps };
  }

  const scenarios = [
    {
      id: "stay_in_a_try_twice",
      label: "Stay in A, try twice",
      steps: [{ type: "attempt" }, { type: "attempt" }],
    },
    {
      id: "switch_b_try_return_a_try_twice",
      label: "Switch to B, try once, return to A, try twice",
      steps: [
        { type: "switch", to: "tenant-b" },
        { type: "attempt" },
        { type: "switch", to: "tenant-a" },
        { type: "attempt" },
        { type: "attempt" },
      ],
    },
    {
      id: "round_trip_b_to_a_no_attempt_in_b",
      label: "Switch to B and back to A (no attempt in B), then try twice",
      steps: [
        { type: "switch", to: "tenant-b" },
        { type: "switch", to: "tenant-a" },
        { type: "attempt" },
        { type: "attempt" },
      ],
    },
    {
      id: "round_trip_then_fresh_approval_in_a",
      label: "Same round trip, get fresh approval in A, try twice",
      steps: [
        { type: "switch", to: "tenant-b" },
        { type: "switch", to: "tenant-a" },
        { type: "reapprove" },
        { type: "attempt" },
        { type: "attempt" },
      ],
    },
  ];

  const policies = ["match_at_dispatch", "consume_on_any_attempt", "invalidate_on_change"];
  const matrix = {};
  const traces = [];

  for (const scenario of scenarios) {
    matrix[scenario.id] = { label: scenario.label };
    for (const policyName of policies) {
      const result = await runScenario(policyName, scenario);
      matrix[scenario.id][policyName] = result.pattern;
      traces.push(result);
    }
  }

  // Separate application-only visibility test:
  // Host does NOT observe the tenant switch, so it dispatches the click into the page.
  // The app invalidated the pending approval during the switch and keeps the order pending.
  await evalJs("window.__tenantDemo.reset(true)");
  const appProposal = await proposeOrder();
  await evalJs(`window.__tenantDemo.switchTenant("tenant-b")`);
  await evalJs(`window.__tenantDemo.switchTenant("tenant-a")`);
  const beforeAppClick = await evalJs("window.__tenantDemo.getOrderStatus()");
  await dispatchApproveClick();
  const appClickEvent = await evalJs("window.__tenantDemo.getLastApproveEvent()");

  const appOnlyVisibilityTest = {
    description:
      "Tenant switch is visible only inside the app. Host still dispatches trusted input; app invalidates pending approval so order stays pending.",
    orderId: appProposal.orderId,
    hostDispatch: { action: "sent", reason: "switch_not_visible_to_host" },
    domEvent: appClickEvent?.domEvent ?? { delivered: false },
    orderTransition: appClickEvent?.orderTransition ?? {
      before: beforeAppClick,
      after: beforeAppClick,
      transitioned: false,
    },
  };

  const output = {
    generatedAt: new Date().toISOString(),
    environment,
    matrix,
    appOnlyVisibilityTest,
    traces,
  };

  writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2) + "\n", "utf8");

  console.log("=== TENANT-SWITCH POLICY MATRIX ===");
  for (const scenario of scenarios) {
    const row = matrix[scenario.id];
    console.log(
      `${row.label} | match=${row.match_at_dispatch} | consume=${row.consume_on_any_attempt} | invalidate=${row.invalidate_on_change}`
    );
  }
  console.log("\n=== APP-ONLY VISIBILITY TEST ===");
  console.log(JSON.stringify(appOnlyVisibilityTest, null, 2));

  page.ws.close();
  clearTimeout(hardTimeout);
  await shutdown();
  process.exit(0);
}

main().catch(async (error) => {
  console.error("Error during execution:", error);
  clearTimeout(hardTimeout);
  await shutdown();
  process.exit(1);
});
