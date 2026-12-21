# WebMCP Self-Approval Vulnerability Test Harness

> **Empirical reproduction and test harness for [W3C Web Machine Learning CG: WebMCP Issue #288](https://github.com/webmachinelearning/webmcp/issues/288#issuecomment-6657278511).**

This repository provides a reproducible minimal testbed demonstrating why **`event.isTrusted`** and **`navigator.userActivation`** cannot protect "propose-then-confirm" WebMCP applications against autonomous computer-use or browser-use agent self-approval.

---

## Technical Articles

This research is documented across a two-part engineering deep dive:

- **Part 1**: [**An Engineer's Guide to WebMCP in Chrome 156**](./articles/part-1-webmcp-architecture.md)  
  *(Also published on [Dev.to](https://dev.to/damisile_ayoola/an-engineers-guide-to-webmcp-in-chrome-156-how-in-browser-tool-calling-actually-works-63j) & [GitHub Gist](https://gist.github.com/Ayoola-tech2024/71fc67feed8decb81d40cbf926274bad))*  
  How in-browser tool registration (`document.modelContext`) works, remote MCP comparison, schemas, tool annotations, and Permissions-Policy isolation.

- **Part 2**: [**The Self-Approval Paradox: Why `isTrusted` and `userActivation` Fail Against Computer-Use Agents**](./articles/part-2-breaking-human-in-the-loop.md)  
  *(Also available as a [GitHub Gist](https://gist.github.com/Ayoola-tech2024/06b11c509831b50df6d26657ce6d93b3))*  
  Detailed analysis of W3C Issue #288, the CDP native input simulation, the Chrome 156 trace logs, and proposed platform mitigations.

---

## The Vulnerability (Issue #288)

When web applications expose JavaScript tools to in-browser agents via `document.modelContext.registerTool(...)`, consequential operations (e.g. purchasing, funds transfer, database writes) typically follow a **propose-then-confirm** pattern:

1. The agent calls a tool (e.g. `propose_order`), which stages the action, creates a pending order, and renders an "Approve" button into the DOM.
2. The tool invocation resolves with `{ status: "pending_approval" }`.
3. The page expects a human operator to review the UI and click "Approve".

**The Flaw**: If the agent host can both execute WebMCP tools and drive browser input (via CDP, WebDriver, or OS accessibility events), the agent can simply locate the confirmation button on the page and click it itself.

```mermaid
sequenceDiagram
    autonumber
    participant Host as Agent Host (CDP / Computer-Use)
    participant WebMCP as WebMCP (document.modelContext)
    participant DOM as Page DOM (<button id="approve">)
    participant Backend as Application State

    Host->>WebMCP: executeTool("propose_order", { sku, qty })
    WebMCP->>Backend: Create pending order
    Backend-->>WebMCP: { status: "pending_approval", orderId: "ord_0001" }
    WebMCP-->>DOM: Render "Approve Order" button
    WebMCP-->>Host: Tool returns status: "pending_approval"
    Note over DOM: Expected: Human operator confirms
    Host->>DOM: Dispatches native click (CDP Input.dispatchMouseEvent)
    Note over DOM: Event isTrusted: true, userActivation.isActive: true!
    DOM->>Backend: Order approved & finalized without human intervention
```

---

## Why `isTrusted` Does Not Protect the Page

A common proposal in discussions was to require page-side confirmation buttons to verify `event.isTrusted` or `navigator.userActivation.isActive`:

```javascript
document.getElementById("approve-order").addEventListener("click", (event) => {
  if (!event.isTrusted) return; // Attempt to block script automation
  if (!navigator.userActivation.isActive) return; // Attempt to enforce user activation
  finalizeOrder();
});
```

Our empirical tests against **Chrome 156 (`156.0.8078.48`)** reveal why this assumption fails:

| Dispatch Method | `event.isTrusted` | `navigator.userActivation.isActive` | Page Validation Result |
| :--- | :---: | :---: | :--- |
| **CDP Input Pipeline** (`Input.dispatchMouseEvent`) | **`true`** | **`true`** | **`approved`** (Agent successfully self-approves) |
| **DOM Script Call** (`element.click()`) | `false` | `false` | **`rejected`** (`untrusted_event`) |

- **`event.isTrusted`** only separates script calls (`element.click()`, `dispatchEvent()`) from browser input pipeline events. Because autonomous agents and computer-use systems dispatch input through the browser's native input pipeline, their events are stamped **`isTrusted: true`** by construction.
- **`navigator.userActivation`** is minted directly when native input events are received.

---

## Repository Structure

- [`index.html`](./index.html): Minimal WebMCP demo catalog registering tools on `document.modelContext` and rendering a protected approval control inside a `data-webmcp-user-decision` container.
- [`driver.mjs`](./driver.mjs): Standalone Node.js driver that launches Chrome with `--enable-features=WebMCP`, calls the tool via CDP, executes a synthetic input click, and records the event log.
- [`trace-run-02.json`](./trace-run-02.json): Actual recorded JSON event trace demonstrating self-approval.
- [`tenant-switch.html`](./tenant-switch.html): Companion fixture for [Issue #288 (`#7916653504`)](https://github.com/webmachinelearning/webmcp/issues/288#issuecomment-7916653504) testing approval invalidation across tenant switches (`A → B → A`) with separate logging of `hostDispatch`, `domEvent`, and `orderTransition`.
- [`tenant-switch-driver.mjs`](./tenant-switch-driver.mjs): CDP runner executing all 4 tenant-switch scenarios across 3 host policies plus the app-only visibility test.
- [`trace-tenant-switch.json`](./trace-tenant-switch.json): Recorded browser trace for the tenant-switch policy matrix and app-only test.

---

## Tenant-Switch Policy Matrix (Issue #288 Follow-Up)

Run with `npm run test:tenant-switch`. Each digit represents one dispatch attempt (`1` = sent, `0` = blocked):

| Steps after approval | Match at dispatch | Consume on any attempt | Invalidate on change |
| :--- | :---: | :---: | :---: |
| Stay in A, try twice | `10` | `10` | `10` |
| Switch to B, try once, return to A, try twice | `010` | `000` | `000` |
| Switch to B and back to A (no attempt in B), then try twice | `10` | `10` | `00` |
| Same round trip, get fresh approval in A, try twice | `10` | `10` | `10` |

In the separate **app-only visibility test** (`appOnlyVisibilityTest` in [`trace-tenant-switch.json`](./trace-tenant-switch.json)), the host does not observe the switch and still dispatches trusted input (`hostDispatch.action = "sent"`, `domEvent.delivered = true`, `domEvent.isTrusted = true`), while the app invalidates the pending approval so `orderTransition` stays `pending` (`reason = "app_invalidated_on_tenant_switch"`).

---

## How to Reproduce

### Prerequisites
1. **Google Chrome 156+** (supports the WebMCP origin trial / flag).
2. **Node.js 18+** with native `WebSocket` and `fetch` support.

### Run

```bash
git clone https://github.com/Ayoola-tech2024/webmcp-self-approval-demo.git
cd webmcp-self-approval-demo
npm test
```

*(Optional: specify custom Chrome binary path via `CHROME_PATH="path/to/chrome" npm test`)*

---

## Specification Recommendations

As posted to [W3C WebML WebMCP Issue #288](https://github.com/webmachinelearning/webmcp/issues/288#issuecomment-6657278511):

1. **Host Non-Synthesis Rule**: The specification should normatively require that conforming agent hosts must not dispatch input into a document while an action initiated by that agent is awaiting decision on the page.
2. **Element-Level Markers**: Decision boundaries should be designated at the DOM container level (`data-webmcp-user-decision`), allowing one approval UI to cover multi-tool batches.
3. **Normative Security Clarification**: Explicitly state that DOM confirmation UI is not an agent security boundary when the host has DOM-automation capabilities.

---

## License

MIT © [Ayoola-tech2024](https://github.com/Ayoola-tech2024)
