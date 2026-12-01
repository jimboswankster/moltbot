import { describe, expect, it, vi } from "vitest";
import { fetchWithSsrFGuard } from "./fetch-guard.js";

// Backport of upstream GHSA-6mgf-v5j7-45cr (46715371b06) and GHSA-qx8j-g322-qj6m:
// a cross-origin redirect must not carry credentials or custom headers.

function redirectResponse(location: string): Response {
  return new Response(null, { status: 302, headers: { location } });
}

function okResponse(body = "ok"): Response {
  return new Response(body, { status: 200 });
}

type LookupFn = NonNullable<Parameters<typeof fetchWithSsrFGuard>[0]["lookupFn"]>;

const createPublicLookup = (): LookupFn =>
  vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as LookupFn;

const getSecondRequestHeaders = (fetchImpl: ReturnType<typeof vi.fn>): Headers => {
  const [, secondInit] = fetchImpl.mock.calls[1] as [string, RequestInit];
  return new Headers(secondInit.headers);
};

describe("fetchWithSsrFGuard redirect headers", () => {
  it("strips sensitive headers when redirect crosses origins", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://cdn.example.com/asset"))
      .mockResolvedValueOnce(okResponse());

    const result = await fetchWithSsrFGuard({
      url: "https://api.example.com/start",
      fetchImpl,
      lookupFn: createPublicLookup(),
      init: {
        headers: {
          Authorization: "Bearer secret",
          "Proxy-Authorization": "Basic c2VjcmV0",
          Cookie: "session=abc",
          Cookie2: "legacy=1",
          "X-Api-Key": "custom-secret",
          "Private-Token": "private-secret",
          "X-Trace": "1",
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "OpenClaw-Test/1.0",
        },
      },
    });

    const headers = getSecondRequestHeaders(fetchImpl);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("proxy-authorization")).toBeNull();
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("cookie2")).toBeNull();
    expect(headers.get("x-api-key")).toBeNull();
    expect(headers.get("private-token")).toBeNull();
    expect(headers.get("x-trace")).toBeNull();
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("user-agent")).toBe("OpenClaw-Test/1.0");
    await result.release();
  });

  it("keeps stripped headers off later hops that return to the first origin", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("https://cdn.example.com/hop"))
      .mockResolvedValueOnce(redirectResponse("https://api.example.com/back"))
      .mockResolvedValueOnce(okResponse());

    const result = await fetchWithSsrFGuard({
      url: "https://api.example.com/start",
      fetchImpl,
      lookupFn: createPublicLookup(),
      init: { headers: { Authorization: "Bearer secret" } },
    });

    const [, thirdInit] = fetchImpl.mock.calls[2] as [string, RequestInit];
    expect(new Headers(thirdInit.headers).get("authorization")).toBeNull();
    await result.release();
  });

  it("keeps headers when redirect stays on same origin", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(redirectResponse("/next"))
      .mockResolvedValueOnce(okResponse());

    const result = await fetchWithSsrFGuard({
      url: "https://api.example.com/start",
      fetchImpl,
      lookupFn: createPublicLookup(),
      init: { headers: { Authorization: "Bearer secret" } },
    });

    const headers = getSecondRequestHeaders(fetchImpl);
    expect(headers.get("authorization")).toBe("Bearer secret");
    await result.release();
  });
});
