import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiFetch } from "./api";

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });

describe("apiFetch", () => {
  it("calls the same-origin /api proxy and always sends credentials (the httpOnly cookie)", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ ok: true }));

    await apiFetch("/products");

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/products");
    expect(init.credentials).toBe("include");
    expect(init.method).toBe("GET");
    expect(init.cache).toBe("no-store");
  });

  it("serialises query params and omits undefined ones", async () => {
    fetchMock.mockResolvedValue(jsonResponse([]));

    await apiFetch("/alerts", { query: { resolved: "false", warehouseId: undefined } });

    expect(fetchMock.mock.calls[0]![0]).toBe("/api/alerts?resolved=false");
  });

  it("sends a JSON body with a Content-Type header for POSTs", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ id: "1" }, { status: 201 }));

    await apiFetch("/stock/movements", { method: "POST", body: { quantity: 3 } });

    const [, init] = fetchMock.mock.calls[0]!;
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(init.body).toBe(JSON.stringify({ quantity: 3 }));
  });

  it("returns the parsed JSON body on success", async () => {
    fetchMock.mockResolvedValue(jsonResponse({ status: "ok" }));

    await expect(apiFetch<{ status: string }>("/health")).resolves.toEqual({ status: "ok" });
  });

  it("returns undefined for a 204 No Content", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await expect(apiFetch("/auth/logout", { method: "POST" })).resolves.toBeUndefined();
  });

  it("throws an ApiError carrying the status and the API's own error message", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "Insufficient stock: available 10, requested 15" }, { status: 409 }),
    );

    const err = (await apiFetch("/stock/movements", { method: "POST", body: {} }).catch((e: unknown) => e)) as ApiError;

    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(409);
    expect(err.message).toBe("Insufficient stock: available 10, requested 15");
  });

  it("falls back to the status text when an error response is not JSON", async () => {
    fetchMock.mockResolvedValue(new Response("<html>Bad Gateway</html>", { status: 502, statusText: "Bad Gateway" }));

    const err = (await apiFetch("/products").catch((e: unknown) => e)) as ApiError;

    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(502);
    expect(err.message).toBe("Bad Gateway");
  });
});
