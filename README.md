# StockPilot — Inventory Management System

[![CI](https://github.com/CodedByYash/StockPilot/actions/workflows/ci.yml/badge.svg)](https://github.com/CodedByYash/StockPilot/actions/workflows/ci.yml)

A full-stack inventory system for small businesses. Every change to stock is recorded as an **immutable ledger entry** inside a **MongoDB transaction**, so quantities never drift and stock can never go negative. On top of the ledger sit purchase orders, sales orders with partial fulfilment, barcode scanning, low-stock alerts, a dashboard, a velocity-based reorder forecast, and an **MCP server** that lets an AI assistant operate the same system through tools.

| | |
|---|---|
| **Live app** | https://stock-pilot-uyly.vercel.app/dashboard |
| **API health check** | https://stock-pilot-two-alpha.vercel.app/health |
| **MCP server** | https://stockpilot-mcp-server.vercel.app/ (endpoint `/mcp`, bearer-token protected) |
| **Stack** | MongoDB · Express · TypeScript · Next.js (App Router) · React 19 · Tailwind CSS 4 · JWT · Jest · Vitest · GitHub Actions |

> **Demo login:** _add your demo account here._ Running `npm run seed` locally creates `admin@example.com` / `Password123!`.

---

## Table of contents

1. [The 30-second pitch](#1-the-30-second-pitch)
2. [Screenshots](#2-screenshots)
3. [Features](#3-features)
4. [Architecture](#4-architecture)
5. [The core idea: the stock ledger](#5-the-core-idea-the-stock-ledger)
6. [Concurrency and transactions](#6-concurrency-and-transactions)
7. [Data model](#7-data-model)
8. [Business flows](#8-business-flows)
9. [How the forecast works](#9-how-the-forecast-works)
10. [Alerts and scheduled jobs](#10-alerts-and-scheduled-jobs)
11. [Authentication and authorization](#11-authentication-and-authorization)
12. [The MCP server](#12-the-mcp-server)
13. [API reference](#13-api-reference)
14. [Frontend and PWA](#14-frontend-and-pwa)
15. [Deployment](#15-deployment)
16. [Testing](#16-testing)
17. [Run it locally](#17-run-it-locally)
18. [Design decisions and trade-offs](#18-design-decisions-and-trade-offs)
19. [Known limitations and what I'd do next](#19-known-limitations-and-what-id-do-next)
20. [Interview Q&A](#20-interview-qa)

---

## 1. The 30-second pitch

Small businesses track stock in spreadsheets, and spreadsheets drift: two people edit at once, someone overwrites a number, and nobody can say *why* a quantity changed.

StockPilot fixes that with one rule: **nothing edits a quantity directly.** Every change (a delivery arriving, a sale shipping, a manual correction) is appended to a ledger as a movement. The current quantity is a cached running total, updated in the same database transaction as the ledger entry. So the history is always auditable, concurrent users can't corrupt the totals, an outbound movement that would push stock below zero is rejected, and a reconciliation tool can prove (or repair) that the cached totals still equal the ledger.

On top of that foundation: purchase and sales orders, barcode scanning from a phone camera, alerts, a dashboard, a reorder forecast that is a plain, explainable average (no black-box ML), and an MCP server so an AI assistant can ask "what's low on stock?" or "create a PO for 50 units of SKU-0012" against the real API.

---

## 2. Screenshots

> Add screenshots to `docs/screenshots/` and keep these links.

| Dashboard | Barcode scan | Purchase orders |
|---|---|---|
| ![Dashboard](docs/screenshots/dashboard.png) | ![Scan](docs/screenshots/scan.png) | ![Purchase orders](docs/screenshots/purchase-orders.png) |

| Sales orders (backorders) | Alerts | Products |
|---|---|---|
| ![Sales orders](docs/screenshots/sales-orders.png) | ![Alerts](docs/screenshots/alerts.png) | ![Products](docs/screenshots/products.png) |

---

## 3. Features

- **Transactional stock ledger.** Append-only `StockMovement` records plus a derived `ProductStock` cache, written together in one transaction.
- **Negative-stock protection.** Outbound movements that exceed available stock are rejected with `InsufficientStockError` (HTTP 409), and a concurrency test proves it under contention.
- **Atomic orders.** Receiving a purchase order or fulfilling a sales order commits the ledger writes, the stock cache and the order document in one transaction.
- **Ledger reconciliation.** `npm run reconcile` compares every cached quantity with the ledger; `npm run rebuild-stock-cache` repairs any drift.
- **Multi-warehouse.** Stock is tracked per product *and* per warehouse.
- **Purchase orders.** Draft → ordered → partially received → received. Partial receipts supported; over-receiving is rejected.
- **Sales orders.** Pending → partially fulfilled → fulfilled, or cancelled. Partial fulfilment with implicit backorders.
- **Barcode scanning.** Phone-camera scanning (`react-zxing`), lookup by code, and scan-to-record movements without knowing a database ID.
- **Alerts.** Static low-stock alerts (reorder point) and velocity-based reorder alerts. Both de-duplicate and auto-resolve.
- **Forecast.** Daily sales velocity (30-day average, shortened for newly stocked products), days of stock remaining, a reorder suggestion with a plain-English reason.
- **Dashboard.** Total stock value, total units, open alerts, top movers (30 days), recent activity feed.
- **Roles.** `admin`, `manager`, `staff`, enforced per route.
- **Hardening.** `helmet` security headers, brute-force throttling on login/register, Zod validation errors returned as 400.
- **CI.** GitHub Actions runs typechecks, API tests against a real MongoDB replica set, web tests and builds on every push and pull request.
- **PWA.** Installable on a phone, with a minimal service worker.
- **MCP server.** Eight tools so an AI assistant can read and operate the inventory.

---

## 4. Architecture

Three deployable pieces live in one repository:

```
StockPilot/
├── api/         Express + TypeScript + Mongoose backend (the only code that touches MongoDB)
├── web/         Next.js frontend
├── mcp-server/  MCP server: a thin tool layer that calls the API over HTTP
├── .github/workflows/ci.yml   CI: API, web and MCP jobs
└── DEPLOYMENT.md
```

```mermaid
flowchart LR
    U["User (browser / phone PWA)"] -->|"HTTPS"| W["Next.js web app<br/>(Vercel)"]
    W -->|"/api/* rewrite<br/>same-origin proxy"| A["Express API<br/>(Vercel serverless function)"]
    AI["AI assistant<br/>(Claude Code, Claude Desktop)"] -->|"MCP over HTTP<br/>bearer token"| M["MCP server<br/>(Vercel)"]
    M -->|"REST + service-account JWT"| A
    A -->|"Mongoose<br/>transactions"| DB[("MongoDB Atlas<br/>replica set")]
    C["Vercel Cron<br/>daily"] -->|"GET /cron/*<br/>CRON_SECRET"| A
```

**Layering inside the API** keeps business rules out of HTTP code:

```mermaid
flowchart TB
    R["Routes<br/>auth + role guards"] --> C["Controllers<br/>Zod validation, HTTP mapping"]
    C --> S["Services<br/>business rules"]
    S --> L["stockService.recordMovement()<br/>the only writer of ledger + cache"]
    L --> M["Mongoose models"]
    M --> D[("MongoDB")]
    E["errorHandler<br/>domain error to HTTP status"] -.-> C
```

- **Routes** attach `requireAuth` / `requireRole(...)`.
- **Controllers** validate input (Zod) and translate results into HTTP responses.
- **Services** hold the business rules: orders, forecasting, alerts, barcode, dashboard, reconciliation.
- **`recordMovement()`** is the single choke point for every quantity change.
- **`errorHandler`** maps domain errors to status codes (`InsufficientStockError` → 409, order errors and Zod validation failures → 400, unknown barcode → 404, duplicate key → 409).

---

## 5. The core idea: the stock ledger

Two collections, with very different roles:

| Collection | Role | Rules |
|---|---|---|
| `StockMovement` | **Source of truth.** One document per change. | Never updated or deleted. Corrections are new offsetting movements. `quantity` is always positive; direction comes from `type`. |
| `ProductStock` | **Derived cache.** Current quantity per product + warehouse. | Written inside `recordMovement()`, in the same transaction as the movement insert. The only other writer is the reconciliation tool, which only ever repairs it to match the ledger. Unique index on `(productId, warehouseId)`. |

Movement types and their effect on quantity:

| Type | Effect |
|---|---|
| `inbound` | `+quantity` |
| `outbound` | `−quantity` (rejected if it would go below zero) |
| `adjustment` | `+quantity` (to reduce stock, record an `outbound` with `referenceType: manual`) |
| `transfer` | `−quantity` out of a warehouse; the receiving leg is a second movement recorded by the caller |

**Why a ledger instead of `UPDATE quantity`?**

- **Auditability.** Every unit that ever entered or left is explained: who, when, why (`referenceType` + `referenceId` point back to the PO or SO).
- **Safe corrections.** History is never rewritten.
- **Feeds the forecast.** Sales velocity is computed from real outbound movements.
- **Rebuildable cache.** `ProductStock` can be recomputed by replaying the ledger: `npm run reconcile` reports every mismatch and `npm run rebuild-stock-cache` repairs it (see [Reconciliation](#reconciliation-proving-the-cache-matches-the-ledger)).

**Why keep a cache at all?** Answering "how many do we have right now?" by summing the whole ledger on every request would get slower as history grows. The cache makes reads O(1), and the transaction guarantees it matches the ledger.

---

## 6. Concurrency and transactions

`recordMovement()` is the heart of the system. All of this happens inside a single `session.withTransaction(...)`:

```mermaid
flowchart TD
    A["recordMovement(input)"] --> B{"quantity > 0?"}
    B -- no --> X1["throw: quantity must be positive"]
    B -- yes --> C["start session / transaction"]
    C --> D{"outbound-style<br/>(delta < 0)?"}
    D -- yes --> E["read current ProductStock"]
    E --> F{"available + delta < 0?"}
    F -- yes --> X2["throw InsufficientStockError<br/>(transaction aborts, nothing written)"]
    F -- no --> G
    D -- no --> G["insert StockMovement"]
    G --> H["findOneAndUpdate ProductStock<br/>$inc quantity, upsert"]
    H --> I["commit"]
```

**Why this is safe under concurrent writes.**

- The ledger insert and the cache update commit together or not at all.
- The cache update uses `$inc`, never "read, add in code, write back", so concurrent increments don't overwrite each other.
- MongoDB transactions use snapshot isolation. If two transactions try to modify the same `ProductStock` document, one gets a write conflict, and `withTransaction` automatically retries it with fresh data. That is what keeps the "check stock, then subtract" logic correct: the retry re-reads the new quantity.
- The sales-order flow never trusts a stock read taken *before* the write. It tries the requested quantity, and the real guard is the check inside the transaction.

**Larger atomic units.** `recordMovement()` normally opens its own transaction. Order flows pass their own `session` so the ledger writes, the stock cache **and the order document** all commit in the same transaction (see [Business flows](#8-business-flows)). The order is always loaded *inside* the transaction, so a retry after a write conflict re-reads fresh data.

**Why a replica set is required.** MongoDB multi-document transactions only work on a replica set (or sharded cluster), because they rely on the oplog. A standalone `mongod` cannot run them.

- **Production:** MongoDB Atlas clusters are replica sets by default, including the free M0 tier.
- **Tests:** `mongodb-memory-server` starts a one-node replica set (`MongoMemoryReplSet`), so tests exercise real transactions rather than a mock.

**How the invariant is tested.** Beyond 50 concurrent inbound writes, the suite fires many outbound movements at *scarce* stock at the same instant, for example 20 concurrent single-unit sales against 5 units. It asserts that exactly 5 succeed, the other 15 fail with a clean `InsufficientStockError`, the final quantity is 0 and never negative, and the cache still equals the ledger afterwards.

### Reconciliation: proving the cache matches the ledger

The invariant that makes the cache safe is `ProductStock.quantity == Σ direction(type) × StockMovement.quantity`. `reconciliationService` checks it for every product and warehouse:

```bash
cd api
npm run reconcile              # dry run: lists every mismatch, changes nothing (exit code 2 if drift found)
npm run rebuild-stock-cache    # repairs drifting rows from the ledger, inside one transaction
```

It also flags any pair whose *ledger* total is negative, which `recordMovement()` can never produce, so it would indicate corruption or a manual edit. A rebuild runs in one transaction, so a movement that commits during the rebuild causes a write conflict and a retry instead of being silently overwritten.

---

## 7. Data model

```mermaid
erDiagram
    USER {
        string name
        string email UK
        string passwordHash
        string role "admin | manager | staff"
        boolean isActive
    }
    PRODUCT {
        string sku UK
        string name
        string barcode UK "sparse"
        number costPrice
        number sellPrice
        number reorderPoint
        number reorderQty
        number leadTimeDays "default 7"
        boolean isActive
    }
    WAREHOUSE {
        string name
        boolean isActive
    }
    PRODUCT_STOCK {
        objectId productId FK
        objectId warehouseId FK
        number quantity "derived cache"
        date lastMovementAt
    }
    STOCK_MOVEMENT {
        objectId productId FK
        objectId warehouseId FK
        string type "inbound | outbound | adjustment | transfer"
        number quantity "always positive"
        string referenceType "purchaseOrder | salesOrder | manual | transfer"
        objectId referenceId
        objectId createdBy FK
        date createdAt
    }
    PURCHASE_ORDER {
        string poNumber UK
        string supplierName
        string status "draft | ordered | partially_received | received | cancelled"
        array lines "productId, orderedQty, receivedQty, unitCost"
    }
    SALES_ORDER {
        string orderNumber UK
        string status "pending | partially_fulfilled | fulfilled | cancelled"
        array lines "productId, qty, fulfilledQty, unitPrice"
    }
    ALERT_LOG {
        objectId productId FK
        objectId warehouseId FK
        string type "low_stock | reorder_suggested"
        string message
        boolean resolved
    }

    PRODUCT ||--o{ PRODUCT_STOCK : "stocked as"
    WAREHOUSE ||--o{ PRODUCT_STOCK : "holds"
    PRODUCT ||--o{ STOCK_MOVEMENT : "moves"
    WAREHOUSE ||--o{ STOCK_MOVEMENT : "location"
    USER ||--o{ STOCK_MOVEMENT : "created by"
    PURCHASE_ORDER ||--o{ STOCK_MOVEMENT : "inbound reference"
    SALES_ORDER ||--o{ STOCK_MOVEMENT : "outbound reference"
    PRODUCT ||--o{ ALERT_LOG : "flagged"
```

Notes:

- **Order lines are embedded** in the order document (they are only meaningful inside their order, and are read and written together). Products are referenced, not embedded.
- **Indexes:** unique `(productId, warehouseId)` on `ProductStock`; `(productId, warehouseId, createdAt desc)` on `StockMovement` for history and velocity queries; unique **sparse** index on `Product.barcode` (not every product has one, but any that does must be unambiguous); text index on product name and SKU.
- **`reorderPoint` of 0 means "not opted in to alerts"**, not "alert at zero".

---

## 8. Business flows

### Receiving a purchase order

```mermaid
sequenceDiagram
    actor U as Manager / Staff
    participant API as Express API
    participant PO as purchaseOrderService
    participant ST as stockService
    participant DB as MongoDB

    U->>API: PATCH /purchase-orders/:id/receive
    API->>PO: receivePurchaseOrder(lines)
    PO->>DB: BEGIN transaction
    PO->>DB: load PO (inside the transaction)
    PO->>PO: validate every line first (on the order? qty <= remaining?)
    loop each received line
        PO->>ST: recordMovement(inbound, session)
        ST->>DB: insert movement + $inc stock
    end
    PO->>DB: save PO (receivedQty, status)
    PO->>DB: COMMIT (ledger + cache + PO together)
    PO-->>U: partially_received or received
```

The whole receipt is **one atomic unit**: the inbound movements, the stock cache and the PO's new `receivedQty` and status commit together or not at all. There is no moment where stock has been added but the PO still shows it as outstanding, which would let the same delivery be received twice.

A receipt is all-or-nothing: if any submitted line is invalid (not on the order, or more than remains), nothing is recorded and the caller corrects and resubmits. Partial *deliveries* are still fully supported: submit only the lines and quantities that actually arrived, and the PO becomes `partially_received`.

Two people receiving against the same PO at once both try to write the same PO document. One gets a write conflict, MongoDB retries it, and the retry re-checks "quantity remaining" against the committed state, so the same units can't be received twice.

### Fulfilling a sales order

```mermaid
sequenceDiagram
    actor U as Staff
    participant SO as salesOrderService
    participant ST as stockService
    participant DB as MongoDB

    U->>SO: fulfill lines (qty = N each)
    SO->>DB: BEGIN transaction
    SO->>DB: load SO (inside the transaction)
    SO->>SO: validate every line first (on the order? qty <= remaining?)
    loop each requested line
        SO->>ST: getCurrentStock(session)
        SO->>ST: recordMovement(outbound, min(available, N), session)
        Note over SO: if available is 0 the line stays fully backordered
    end
    SO->>DB: save SO (fulfilledQty, status)
    SO->>DB: COMMIT (ledger + cache + SO together)
```

- **Partial fulfilment + backorder.** Each line ships what current stock allows, up to the requested quantity. Backorder is **derived**, not stored: `qty − fulfilledQty`.
- **No oversell under contention.** Stock is read *inside* the transaction. If a concurrent order takes the same units first, MongoDB raises a write conflict on the stock row and the transaction re-runs against the committed quantity. `recordMovement()` re-checks `available + delta >= 0` as the final guard.
- **Atomic with the order.** The ledger, the stock cache and the order's `fulfilledQty` and status commit together, so the order can never disagree with the ledger.
- You can call fulfil again later (after restocking) to top up the order.
- A fully fulfilled order cannot be cancelled; you issue a return or adjustment instead.

### Scan to record

`GET /barcode/:code` resolves a scanned code to its product plus stock in every warehouse. `POST /barcode/movements` resolves the barcode internally and calls the same `recordMovement()`, so a phone workflow never needs a MongoDB ID and gets identical guarantees.

---

## 9. How the forecast works

The forecast is deliberately simple and fully explainable: a **trailing average of daily sales** (up to 30 days) compared against the product's **supplier lead time**. There is no machine learning.

**Inputs**

- `totalOutbound`: sum of `outbound` movement quantity for that product and warehouse in the last 30 days.
- `windowDays`: how many days to average over: `clamp(days since the product's first movement in this warehouse, 1, 30)`.
- `currentStock`: from the `ProductStock` cache.
- `leadTimeDays`: a per-product field (default 7).

**Calculation**

```
windowDays           = clamp(daysSinceFirstMovement, 1, 30)
dailyVelocity        = totalOutbound(last 30 days) / windowDays
daysOfStockRemaining = currentStock / dailyVelocity
reorderSuggested     = daysOfStockRemaining <= leadTimeDays
suggestedReorderQty  = ceil(dailyVelocity × leadTimeDays × 1.2)
```

The `1.2` is a 20% safety buffer to absorb demand variance.

```mermaid
flowchart TD
    A["Product + warehouse"] --> B["Sum outbound qty over last 30 days<br/>+ find first movement date"]
    B --> C["windowDays = clamp(days since first movement, 1, 30)"]
    C --> D["velocity = total / windowDays"]
    D --> E{"velocity = 0?"}
    E -- yes --> F["No forecast<br/>reason: not enough sales history"]
    E -- no --> G["daysRemaining = stock / velocity"]
    G --> H{"daysRemaining <= leadTimeDays?"}
    H -- no --> I["OK: comfortably ahead of lead time"]
    H -- yes --> J["Suggest reorder<br/>qty = ceil(velocity x leadTime x 1.2)"]
```

**Why `windowDays` and not a flat 30?** A product first stocked 5 days ago that sold 10 units really sells 2 a day. Dividing by 30 would report 0.33 a day, understate demand six-fold, and delay the reorder alert exactly when a new product is most likely to sell out. Using the product's age fixes that, and for any product with 30 or more days of history it is identical to dividing by 30. The start of history is the first movement *of any type* (not the first sale), so a product that sat unsold for 20 days and then sold one unit isn't read as 1 a day. The window is never shorter than one day, so a sale an hour after stocking isn't read as a huge rate. When the window is shorter than 30 days the explanation text says so.

**Worked example (from the test suite).** Lead time 15 days, stocked 60 days ago. Stock 40, sell 30 within the window → 10 left. `windowDays = 30`, `velocity = 30 / 30 = 1/day`, `daysRemaining = 10 / 1 = 10`, and `10 <= 15` → reorder suggested, quantity `ceil(1 × 15 × 1.2) = 18`.

**Why a plain average and not ML?**

- With a small shop and tens of SKUs, there is not enough history to train anything honest.
- A mean is **explainable**: every suggestion comes with a sentence a store owner can verify with a calculator.
- It is cheap, deterministic and easy to test; the unit tests assert the exact numbers.
- It is an obvious baseline to beat before adding complexity.

**Where it is still weak, and what I'd change** (details in [limitations](#19-known-limitations-and-what-id-do-next)): it is blind to seasonality and trends, it treats all 30 days equally, it doesn't subtract stock already on order, and the suggested quantity ignores the product's `reorderQty`. The natural upgrades are exponential smoothing for spiky SKUs and netting open purchase orders.

---

## 10. Alerts and scheduled jobs

Two complementary alert types, both stored in `AlertLog`:

| Alert | Trigger | Catches |
|---|---|---|
| `low_stock` | `quantity <= reorderPoint` (only when `reorderPoint > 0`) | Sudden drops, regardless of sales history |
| `reorder_suggested` | Forecast says stock runs out before lead time | Slow-bleed items *before* they cross a manual threshold |

Both jobs follow the same pattern:

1. **Create** one open alert for each product + warehouse that qualifies.
2. **De-duplicate:** if an open alert already exists, don't create another.
3. **Auto-resolve:** open alerts for items that no longer qualify (for example after a restock) are marked resolved on the next run.

**Scheduling.** Locally, `node-cron` runs the jobs (hourly low-stock check, 2 AM reorder check). On Vercel there is no long-lived process, so `api/vercel.json` registers **Vercel Cron** jobs that call `GET /cron/reorder` (02:00 UTC) and `GET /cron/low-stock` (03:00 UTC). Those endpoints require `Authorization: Bearer <CRON_SECRET>`, compared with `timingSafeEqual`, and **fail closed** (HTTP 503) if the secret isn't configured. Managers can also trigger both checks on demand from the Alerts page.

---

## 11. Authentication and authorization

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    B->>A: POST /auth/login (email, password)
    A->>A: bcrypt compare, sign JWT {userId, role}
    A-->>B: Set-Cookie token (httpOnly, sameSite=lax, secure in prod, 7 days)
    B->>A: GET /dashboard/summary (cookie sent automatically)
    A->>A: requireAuth verifies JWT, requireRole checks role
    A-->>B: 200 JSON
```

- **Passwords** are hashed with bcrypt.
- **Browser sessions** use a JWT in an **httpOnly cookie**, so JavaScript (and therefore XSS) cannot read the token.
- **Non-browser callers** (the MCP server) send the same JWT as `Authorization: Bearer ...`. The same middleware accepts either; the cookie takes precedence when both are present.
- **First registered user becomes `admin`**; everyone after defaults to `staff` and must be promoted. This stops an open registration endpoint from handing out admin access.
- **Role rules** are declared per route:

| Capability | admin | manager | staff |
|---|:--:|:--:|:--:|
| View products, orders, stock, alerts, dashboard, forecast | ✅ | ✅ | ✅ |
| Record stock movements, scan-to-record | ✅ | ✅ | ✅ |
| Create sales orders, fulfil, receive purchase orders, resolve alerts | ✅ | ✅ | ✅ |
| Create / edit products, create / mark-ordered purchase orders | ✅ | ✅ | ❌ |
| Cancel sales orders, run alert/forecast checks manually | ✅ | ✅ | ❌ |
| Delete products, manage warehouses | ✅ | ❌ | ❌ |

- **Brute-force throttling.** Failed `POST /auth/login` and `/auth/register` attempts are rate limited by two stacked limiters: 5 failures per IP + email per 15 minutes, and 30 failures per IP. Successful logins don't count. Two limiters stop one noisy address from locking everyone out of their own account. The store is in-memory and per process, so on serverless it is best-effort; a shared store (Redis) would make it strict.
- **Security headers.** `helmet` sets `nosniff`, HSTS, frame protection and removes `X-Powered-By`. The API trusts the platform proxy (`trust proxy`, configurable with `TRUST_PROXY`) so rate limits see the real client address.
- **Validation errors are 400.** Zod validation failures are returned as `400` with a readable message, not `500`.
- **Cookie vs. CORS:** the web app calls `/api/*` on its *own* domain and Next.js rewrites it to the API. That keeps the login cookie first-party (a cookie from a separate `*.vercel.app` API domain would be blocked as third-party by Safari and strict Chrome) and removes the need for cross-origin requests from the browser.

---

## 12. The MCP server

[MCP (Model Context Protocol)](https://modelcontextprotocol.io) lets an AI assistant call tools. This server exposes StockPilot as tools so questions like *"what's low on stock?"* are answered by calling the real API rather than guessing.

It is a **thin translation layer with no database access.** All rules (ledger, transactions, validation) stay in the API, so the AI cannot bypass them.

| Tool | Type | What it does |
|---|---|---|
| `check_stock` | read | SKU → stock in one or all warehouses, with reorder point |
| `search_products` | read | Text search by name or SKU |
| `get_low_stock_alerts` | read | Open (or all) alerts |
| `get_forecast` | read | Velocity-based reorder forecast by SKU |
| `get_dashboard_summary` | read | Stock value, units, top movers |
| `create_purchase_order` | write | Resolves warehouse and **every** SKU first, so one typo fails the whole request instead of creating a partial PO |
| `receive_purchase_order` | write | Looks up a PO by number; supports partial receipt |
| `record_stock_movement` | write | Inbound / outbound / adjustment by barcode |

Design points worth knowing:

- **Service account, not user login.** There is no browser or login form in an MCP context. A dedicated service account (role `manager`, deliberately not `admin`) gets a long-lived JWT created by `npm run create-service-account`.
- **Two transports.** `stdio` for local clients, and Streamable HTTP (`src/http.ts`, stateless) for hosting on Vercel, protected by `MCP_AUTH_TOKEN`. The endpoint refuses all requests if that token isn't configured.
- **Resolvers** let people and AI use SKUs and warehouse names instead of MongoDB ObjectIds.
- **Business errors pass through intact** ("only 6 remaining", "available 20") so the assistant can explain what went wrong.
- **Verification scripts** (`npm run verify:*`) spawn the real server as a child process and drive it through an actual MCP handshake against a stub API.

---

## 13. API reference

All routes except `/health`, `/auth/register`, `/auth/login` and `/auth/logout` require authentication. Roles are listed where restricted.

| Area | Endpoints |
|---|---|
| Health | `GET /health` |
| Auth | `POST /auth/register` · `POST /auth/login` · `POST /auth/logout` · `GET /auth/me` |
| Products | `GET /products` · `GET /products/:id` · `POST /products` (admin, manager) · `PATCH /products/:id` (admin, manager) · `DELETE /products/:id` (admin) |
| Warehouses | `GET /warehouses` · `POST /warehouses` (admin) · `PATCH /warehouses/:id` (admin) · `DELETE /warehouses/:id` (admin, deactivates) |
| Stock | `POST /stock/movements` · `GET /stock/:productId/:warehouseId` · `GET /stock/:productId/history` |
| Purchase orders | `GET /purchase-orders` · `GET /purchase-orders/:id` · `POST /purchase-orders` (admin, manager) · `PATCH /purchase-orders/:id/mark-ordered` (admin, manager) · `PATCH /purchase-orders/:id/receive` |
| Sales orders | `GET /sales-orders` · `GET /sales-orders/:id` · `POST /sales-orders` · `PATCH /sales-orders/:id/fulfill` · `PATCH /sales-orders/:id/cancel` (admin, manager) |
| Barcode | `GET /barcode/:code` · `POST /barcode/movements` |
| Alerts | `GET /alerts?resolved=` · `PATCH /alerts/:id/resolve` · `POST /alerts/run-check` (admin, manager) |
| Forecast | `GET /forecast/:productId` (`?warehouseId=` optional) · `POST /forecast/run-check` (admin, manager) |
| Dashboard | `GET /dashboard/summary` (`?warehouseId=` optional) |
| Cron (secret-protected) | `GET /cron/low-stock` · `GET /cron/reorder` |

**Error mapping**

| Situation | Status |
|---|---|
| Not logged in / bad or expired token | 401 |
| Wrong role | 403 |
| Insufficient stock | 409 |
| Too many failed login/register attempts | 429 |
| Duplicate unique value (SKU, barcode, PO number) | 409 |
| Order rule violated, validation failed | 400 |
| Unknown barcode | 404 |

Example:

```bash
curl -c cookies.txt -X POST http://localhost:4000/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.com","password":"Password123!"}'

curl -b cookies.txt -X POST http://localhost:4000/stock/movements \
  -H "Content-Type: application/json" \
  -d '{"productId":"<id>","warehouseId":"<id>","type":"outbound","quantity":15,"referenceType":"manual"}'
# 409 {"error":"Insufficient stock for product ... available 10, requested 15"}
```

---

## 14. Frontend and PWA

- **Next.js App Router** with pages for login, dashboard, products, warehouses, purchase orders, sales orders, alerts, and barcode scan.
- **Barcode scanning** uses `react-zxing`, which uses the native `BarcodeDetector` where available and falls back to WASM decoding elsewhere. Manual code entry is also supported.
- **Sales-order UI makes backorders visible** ("N backordered" per line) instead of hiding them.
- **PWA:** a generated manifest, icons rendered on request via `next/og`, and a deliberately small service worker that caches the app shell (stale-while-revalidate) and **never caches `/api/*` or non-GET requests**, because inventory data must be live. This is honest offline support for the shell, not offline data.
- **Design:** a custom "Ledger" look (ink and paper tones, alert "stamps") built with Tailwind CSS 4 and system font stacks (no external font fetch).

---

## 15. Deployment

Three Vercel projects from one repo, each with its own **Root Directory**: `api`, `web`, `mcp-server`. Database on MongoDB Atlas (free M0 is a replica set, so transactions work). Full steps are in [`DEPLOYMENT.md`](DEPLOYMENT.md).

```mermaid
flowchart LR
    GH["GitHub repo"] --> V1["Vercel project: api<br/>root = api"]
    GH --> V2["Vercel project: web<br/>root = web"]
    GH --> V3["Vercel project: mcp-server<br/>root = mcp-server"]
    V1 --> ATLAS[("MongoDB Atlas")]
```

Things that are specific to serverless and worth being able to explain:

- **Database connections.** `ensureDB()` caches the in-flight connection promise at module scope so a warm function instance reuses one connection (`maxPoolSize: 5`) instead of opening one per request, and it never calls `process.exit`, so a failed connect returns a 500 and the next invocation retries.
- **Scheduled jobs** use Vercel Cron instead of `node-cron` (no long-lived process). On the Hobby plan, cron runs at most once a day.
- **Atlas network access** is `0.0.0.0/0` because Vercel functions have no fixed IPs; the database user and password are the protection.
- **Same-origin proxy** via `rewrites()` in `next.config.ts` (see [section 11](#11-authentication-and-authorization)).

---

## 16. Testing

```bash
cd api && npm test      # jest --runInBand, uses an in-memory MongoDB replica set
cd web && npm test      # vitest
```

| Suite | What it proves |
|---|---|
| `stockService.test.ts` | Inbound applies correctly; an outbound that would go negative is rejected **and stock is unchanged**; **50 concurrent inbound writes** sum exactly; mixed concurrent inbound/outbound is exact; and **scarce-stock contention**: 20 concurrent sales against 5 units give exactly 5 successes, 15 clean `InsufficientStockError`s and a final quantity of 0, 30 sales of 3 against 10 units give exactly 3 successes, mixed sizes never oversell, and the cache equals the ledger afterwards |
| `reconciliationService.test.ts` | No drift on a consistent ledger; a tampered cache row is detected (dry run changes nothing), repaired with `apply`, and a re-run is clean; a missing cache row is recreated; an orphan cache row is zeroed; a negative ledger total is flagged |
| `forecastService.test.ts` | Zero history → no forecast; exact velocity and days-remaining by hand-computed expectation; **a newly stocked product is averaged over its real age, not a flat 30 days**; the window never drops below 1 day and caps at 30; sales outside the 30-day window are ignored; reorder alerts are created, de-duplicated and auto-resolved |
| `salesOrderService.test.ts` | Full fulfilment, partial fulfilment and backorder, zero-stock lines, topping up later, over-request rejection, cancellation rules |
| `purchaseOrderService.test.ts` | Partial receipt, full receipt, over-receipt rejection, product not on the order |
| `alertService.test.ts` | Creation, de-duplication, no alert above threshold, `reorderPoint: 0` opt-out, auto-resolve on restock |
| `barcodeService.test.ts` | Lookup, unknown code, inactive products ignored, scan-to-record |
| `auth.middleware.test.ts` | Cookie auth, Bearer auth, precedence, malformed or wrong-secret tokens rejected |
| `security.test.ts` (no DB) | Helmet headers present and `X-Powered-By` hidden; malformed input returns 400, not 500; failed logins are throttled with 429 and `Retry-After`; successful logins don't consume the budget; locking one account doesn't lock another; one IP cycling accounts is still capped |
| `stockRoutes.test.ts` (no DB) | `GET /stock/:productId/history` reaches the history handler instead of being read as a warehouse id (this test fails against the old route order) |
| `web/lib/api.test.ts` | The API client sends credentials, builds query strings, serialises bodies, returns `undefined` on 204, and raises `ApiError` with the API's own message or the status text |

The database-backed tests run against a real one-node replica set, so they exercise real transactions. The MCP server has its own protocol-level verification scripts (`npm run verify:tools`, `verify:write-tools`, and so on).

**CI** (`.github/workflows/ci.yml`) runs on every push to `main` and every pull request: API typecheck and tests (with the MongoDB binary cached), web typecheck, tests and production build, and the MCP server build. ESLint runs non-blocking while a backlog of React `set-state-in-effect` findings is cleared.

---

## 17. Run it locally

You need Node.js 20+ and a MongoDB **replica set** (a free Atlas cluster is easiest; a bare local `mongod` will not support transactions).

```bash
# 1. API
cd api
cp .env.example .env     # set MONGO_URI and JWT_SECRET
npm install
npm run seed             # WARNING: wipes the database, then loads 2 warehouses, 40 products, 90 days of history
npm run dev              # http://localhost:4000
npm run reconcile        # optional: check the stock cache against the ledger

# 2. Web (second terminal)
cd web
cp .env.local.example .env.local
npm install
npm run dev              # http://localhost:3000
```

Log in with `admin@example.com` / `Password123!`.

**MCP server (optional):**

```bash
cd api && npm run create-service-account    # prints a token
cd ../mcp-server
cp .env.example .env                        # paste the token into MCP_SERVICE_TOKEN
npm install && npm run dev
```

---

## 18. Design decisions and trade-offs

| Decision | Why | Trade-off |
|---|---|---|
| Append-only ledger + cached totals | Audit trail, safe corrections, forecast data, fast reads | Two collections to keep consistent; the transaction is what guarantees it |
| One function writes all stock changes | Invariants live in exactly one place | Callers can't bypass it (by design), but it must stay disciplined |
| MongoDB transactions | Ledger and cache commit atomically | Requires a replica set; slightly slower than a single write |
| `$inc` for the cache | No lost updates under concurrency | Cache can only be corrected by new movements or a rebuild |
| Partial fulfilment + backorder | Matches how real orders work | Backorder is derived rather than stored, so it needs no extra bookkeeping but can't be queried directly |
| One transaction per receipt / fulfilment (ledger + cache + order document) | The order can never disagree with the ledger; no double-receiving | A receipt with one bad line is rejected whole; submit only what actually arrived |
| Plain moving-average forecast (30 days, shortened for new products) | Explainable, testable, no infra | No seasonality or trend handling |
| JWT in httpOnly cookie | XSS can't read it | Needs same-origin handling (solved with the rewrite proxy) and CSRF awareness (`sameSite=lax`) |
| Reconciliation tool instead of trusting the cache blindly | The invariant is checkable and repairable at any time | An operational step to run and monitor |
| In-memory rate limiter | Zero infrastructure, protects login immediately | Per instance on serverless: best-effort, not a hard guarantee |
| MCP as a thin layer over the API | AI can't bypass business rules | One extra network hop |
| Vercel + Atlas | Free tier, fast to ship | Serverless constraints (cron, connections, cold starts) |

---

## 19. Known limitations and what I'd do next

Being upfront about these is part of the design review.

**Recently fixed** (found in my own review of the code):

- The stock-history route was unreachable because `/:productId/:warehouseId` was declared before `/:productId/history`. Order swapped, with a regression test that fails on the old order.
- The cache-rebuild tool referenced in a model comment didn't exist. It now does (`npm run reconcile` / `npm run rebuild-stock-cache`), with tests.
- Purchase-order receipts and sales-order fulfilments updated the ledger and the order document in separate steps. They are now one transaction.
- Scarce-stock concurrency had no test. It does now.
- The forecast divided by 30 even for newly stocked products. It now divides by the product's actual age, capped at 30.
- Zod validation failures returned 500. They now return 400.
- The low-stock alert job raised an alert for **every** product with a reorder point, however well stocked, because the query never compared quantity to the reorder point. Found by the first CI run; fixed, and the existing alert tests now pass.
- A forecast test helper tried to backdate movements by assigning `createdAt`, which Mongoose silently ignores (it is immutable under `timestamps`). It now writes through the raw collection.
- No CI, no security headers and no login throttling. All added.

**Still open:**

1. **First-ever movement uses an upsert.** The unique index prevents duplicate stock rows, but simultaneous *first* writes for a brand-new product + warehouse pair are not specifically tested.
2. **Forecast simplifications.** No seasonality or trend, equal weight on every day in the window, no netting of open purchase orders, and the suggested quantity ignores the product's `reorderQty`.
3. **Alert jobs loop sequentially.** Fine for tens of SKUs; at scale they should be batched or aggregated in the database.
4. **The rate limiter is in-memory and per instance.** On serverless that is best-effort. A shared store (Redis) would make it strict. There is also no CSRF token (`sameSite=lax` is the mitigation).
5. **Cancelling a sales order is its own read-then-write**, not part of the fulfilment transaction, so a cancel racing a fulfil could leave a stale status.
6. **Web test coverage is thin.** Only the API client is unit tested; pages and components are not. ESLint also reports six pre-existing `react-hooks/set-state-in-effect` errors (data fetching inside `useEffect`), so lint is non-blocking in CI for now.
7. **Seeding wipes the database.** That's intentional for demos, but it must never be pointed at real data.
8. **SKU resolver in the MCP server** goes through the search endpoint and filters for an exact match. At thousands of SKUs it should use a dedicated indexed lookup.

**Roadmap:** run the reconciliation check on a schedule and alert on drift, per-product movement history UI, stock transfers with an atomic two-leg endpoint, exponential smoothing for forecasting (measured against this baseline), a shared rate-limit store, and multi-channel sync (Shopify/WooCommerce webhooks).

---

## 20. Interview Q&A

### Product and design

**What problem does this solve?**
Spreadsheet inventory drifts and has no history. StockPilot gives a small business one trustworthy number per product per warehouse, with an explanation for every change.

**Why did you design it around a ledger?**
Because "why is this number what it is?" must always be answerable. Every change is an immutable movement tied to the PO, SO or manual action that caused it. Corrections are new movements, never edits.

**Why store both the ledger and a current-quantity table?**
The ledger is the truth; the cache is for speed. Summing a growing ledger on every read would slow down, so the cache gives O(1) reads, and it is updated in the same transaction as the ledger insert so the two can't disagree.

**Why MongoDB for an inventory system?**
Flexible documents fit embedded order lines naturally, and Atlas gives a free replica set with transactions. Honestly, a relational database would also be a strong choice here (foreign keys, `CHECK (quantity >= 0)`, row locks); I chose MongoDB for the MERN stack I know and because transactions cover the one place that needed strict consistency.

### Concurrency and correctness

**How do you guarantee stock never goes negative?**
`recordMovement()` checks `available + delta < 0` *inside* the transaction and throws `InsufficientStockError`, which aborts the transaction so nothing is written. Every path into the ledger goes through that function.

**Two people sell the last unit at the same moment. What happens?**
Both transactions read the same snapshot, but only one can modify the `ProductStock` document first. The other gets a write conflict, MongoDB's `withTransaction` retries it, and on the retry it sees the reduced quantity and fails with `InsufficientStockError` (409). No oversell.

**Why do you need a replica set?**
Multi-document transactions rely on the oplog, which only exists on replica sets and sharded clusters. Atlas is a replica set by default, and the tests use `MongoMemoryReplSet` so they run real transactions.

**How do you know it's correct, not just believed to be?**
There is a concurrency suite that runs against a real MongoDB replica set. It fires 50 simultaneous inbound writes and a mixed inbound/outbound run, and asserts the exact final quantity. It also fires many outbound movements at scarce stock at once: 20 concurrent single-unit sales against 5 units must give exactly 5 successes, 15 clean `InsufficientStockError`s, and a final quantity of 0, never below. Afterwards a reconciliation check confirms the cache still equals the ledger.

**Why `$inc` instead of read-modify-write?**
`$inc` is atomic on the server. Reading a number, adding in application code and writing it back would lose updates under concurrency.

**What if the cache gets out of sync with the ledger?**
By design that shouldn't happen, since they commit together. If it ever did, the ledger wins. `npm run reconcile` compares every cached quantity to the ledger and reports mismatches (and negative ledger totals), and `npm run rebuild-stock-cache` repairs them inside one transaction. It's tested by deliberately tampering with the cache and checking it is detected and fixed.

**Is receiving a purchase order atomic?**
Yes. The inbound movements, the stock cache and the PO's `receivedQty` and status commit in one transaction, so the order can't disagree with the ledger and the same delivery can't be received twice. The trade-off is that a receipt is all-or-nothing: if one submitted line is invalid, nothing is recorded and you resubmit. Partial deliveries are still supported by submitting only what actually arrived. (An earlier version committed each line separately and saved the PO afterwards; I changed it after reviewing the failure window.)

**What happens when a sales order can't be fully fulfilled?**
Partial fulfilment: ship what's available, leave the rest outstanding. Backorder is derived as `qty − fulfilledQty`, and fulfil can be called again after restocking.

### Forecasting

**Explain your forecasting exactly.**
Velocity is total outbound units in the last 30 days divided by the number of days the product has actually existed in that warehouse, capped at 30 and never less than 1. Days of stock remaining is current stock divided by velocity. If that is at or below the product's lead time, I flag a reorder and suggest `ceil(velocity × leadTime × 1.2)` units. The 1.2 is a 20% safety buffer.

**Why not use machine learning?**
There isn't enough data per SKU for a model I could defend, and a store owner can verify a plain average in their head. I'd rather ship an honest baseline than a black box.

**What are the weaknesses?**
No seasonality or trend, equal weight on every day in the window, it ignores stock already on order, and the suggested quantity ignores the product's `reorderQty`. (It used to understate velocity for new products by always dividing by 30; it now divides by the product's age, capped at 30.) The fixes I'd make next are exponential smoothing, measured against this baseline, and netting open POs.

**How would you improve it?**
Measure forecast error (for example MAPE) against held-out weeks, try exponential smoothing and compare with the baseline, add seasonality only if the data shows it, and use service-level-based safety stock instead of a flat 20%.

### Security

**How does authentication work?**
Login verifies a bcrypt hash and issues a JWT in an httpOnly, `sameSite=lax` cookie (`secure` in production). The same middleware also accepts a Bearer token for non-browser clients like the MCP server.

**Why a cookie instead of localStorage?**
JavaScript can't read an httpOnly cookie, so an XSS bug can't steal the session token.

**Isn't a cookie vulnerable to CSRF?**
`sameSite=lax` blocks cross-site cookie sending on state-changing requests like POST and PATCH. For stricter protection I'd add CSRF tokens or `sameSite=strict`.

**How do you stop someone registering as admin?**
Only the first registered user becomes admin; everyone else is `staff` until an admin promotes them.

**How is the cron endpoint protected?**
It requires `Authorization: Bearer <CRON_SECRET>`, compared in constant time, and fails closed if the secret isn't set.

**What have you done to harden it, and what would you do before real customers?**
Done: `helmet` headers, throttling of failed logins (per account and per IP), validation errors returned as 400, and a secret-protected cron endpoint. Next: a shared rate-limit store so throttling is strict on serverless, CSRF tokens, audit logging of admin actions, and stricter Atlas network rules.

**How do you stop brute-force login attempts?**
Two stacked limiters on login and register that count only *failed* attempts: 5 per IP + email and 30 per IP per 15 minutes. Two, so a noisy address can't lock other users out of their own accounts. The honest limit is that the default store is per process, so on serverless it's best-effort until it uses Redis.

### Architecture and deployment

**Why three deployments?**
They have different lifecycles and runtimes: the API is serverless Express, the web is Next.js, the MCP server is a separate protocol endpoint. Each deploys independently from the same repo.

**Why proxy `/api/*` through Next.js?**
So the login cookie is first-party. A cookie from a different `*.vercel.app` domain is third-party and blocked by Safari and strict Chrome. It also removes CORS from the browser path.

**How do you handle database connections on serverless?**
`ensureDB()` caches the connection promise at module scope so warm invocations reuse one pooled connection, and it doesn't kill the process on failure, so the next request retries.

**Why Vercel Cron instead of `node-cron`?**
Serverless has no long-lived process to hold a timer. Cron endpoints are protected with a secret, and `node-cron` is still used for local development.

**How would it scale?**
The API is stateless, so it scales horizontally. The pressure points would be hot `ProductStock` documents (write conflicts on very popular SKUs), the sequential alert jobs, and ledger growth, which I'd handle with batching, archiving or partitioning old movements, and per-warehouse sharding if needed.

### MCP and AI

**What is MCP and why add it?**
Model Context Protocol is a standard way for AI assistants to call tools. It lets someone ask in plain language and have the assistant call the real API, which demonstrates designing a system that is useful to both humans and agents.

**How do you stop the AI doing something dangerous?**
The MCP server has no database access and calls the same API, so every business rule still applies (for example it cannot oversell). It authenticates as a `manager` service account (not admin), and the HTTP endpoint needs its own bearer token.

**Why a service account?**
There's no interactive login in an MCP context, so a dedicated non-admin identity with a long-lived token is the practical option.

### Testing and quality

**What's your testing strategy?**
Service-level tests against a real in-memory replica set, so transactions and aggregations are real; DB-free tests for the HTTP edge (security headers, rate limiting, route order); web unit tests for the API client; and protocol-level verification scripts for the MCP server. CI runs it all on every push. The highest-value tests are the concurrency tests (including scarce-stock contention) and the exact-math forecast tests.

**What's missing?**
Web component and page tests (only the API client is covered), a test for simultaneous first-ever writes to a brand-new product and warehouse, and end-to-end tests. I'd add Playwright smoke tests next.

### Reflection

**What was hardest?**
Making sure a quantity can't go wrong under concurrency, and being disciplined about routing every change through one function.

**What would you do differently?**
Write the cache-rebuild tool and CI from day one instead of retrofitting them, and consider PostgreSQL for the transactional core (a `CHECK (quantity >= 0)` constraint would enforce the invariant in the database itself). The order-plus-ledger transaction is already done.

**What are you proudest of?**
The invariant is enforced in one place and tested under contention, it can be audited with a reconciliation tool, the forecast is explainable down to the formula, and the limitations are written down rather than hidden.

---

## License

Add a license file if you plan to open-source this (MIT is a common choice).
