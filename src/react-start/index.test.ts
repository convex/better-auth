import { afterEach, describe, expect, it, vi } from "vitest";
import { convexBetterAuthReactStart } from "./index.js";

const SITE_URL = "https://test.convex.site";
const CONVEX_URL = "https://test.convex.cloud";

const setup = () => {
  const { handler } = convexBetterAuthReactStart({
    convexUrl: CONVEX_URL,
    convexSiteUrl: SITE_URL,
  });
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response());
  return { handler, fetchSpy };
};

const initOf = (
  spy: ReturnType<typeof vi.spyOn>
): RequestInit & { duplex?: string } =>
  (spy.mock.calls[0]?.[1] as RequestInit & { duplex?: string }) ?? {};

const headersOf = (spy: ReturnType<typeof vi.spyOn>): Headers =>
  new Headers(initOf(spy).headers);

describe("convexBetterAuthReactStart handler", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("strips hop-by-hop headers from the forwarded request", async () => {
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/sign-in/email",
      {
        method: "POST",
        headers: {
          "transfer-encoding": "chunked",
          "content-length": "42",
          connection: "keep-alive",
          "content-type": "application/json",
        },
        body: JSON.stringify({ email: "test@example.com" }),
      }
    );
    await handler(request);
    const headers = headersOf(fetchSpy);
    expect(headers.get("transfer-encoding")).toBeNull();
    expect(headers.get("content-length")).toBeNull();
    expect(headers.get("connection")).toBeNull();
  });

  it("forwards to upstream URL preserving path and query", async () => {
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/sign-in/email?foo=bar",
      { method: "POST", body: "{}" }
    );
    await handler(request);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `${SITE_URL}/api/auth/sign-in/email?foo=bar`
    );
  });

  it("sets host and forwarding headers", async () => {
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/sign-in/email",
      { method: "POST", body: "{}" }
    );
    await handler(request);
    const headers = headersOf(fetchSpy);
    expect(headers.get("host")).toBe(new URL(SITE_URL).host);
    expect(headers.get("x-forwarded-host")).toBeNull();
    expect(headers.get("x-forwarded-proto")).toBeNull();
    expect(headers.get("x-better-auth-forwarded-host")).toBe("app.example.com");
    expect(headers.get("x-better-auth-forwarded-proto")).toBe("https");
  });

  it("drops x-forwarded-* headers the request arrived with", async () => {
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/sign-in/email",
      {
        method: "POST",
        body: "{}",
        headers: {
          "x-forwarded-host": "evil.example",
          "x-forwarded-proto": "http",
        },
      }
    );
    await handler(request);
    const headers = headersOf(fetchSpy);
    expect(headers.get("x-forwarded-host")).toBeNull();
    expect(headers.get("x-forwarded-proto")).toBeNull();
    expect(headers.get("x-better-auth-forwarded-host")).toBe("app.example.com");
    expect(headers.get("x-better-auth-forwarded-proto")).toBe("https");
  });

  it("sends the browser's Sec-Fetch-Mode in its own header", async () => {
    // fetch overwrites Sec-Fetch-Mode on the outgoing request
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/oauth2/authorize",
      { headers: { "sec-fetch-mode": "navigate" } }
    );
    await handler(request);
    expect(
      headersOf(fetchSpy).get("x-better-auth-forwarded-sec-fetch-mode")
    ).toBe("navigate");
  });

  it("drops a forwarded Sec-Fetch-Mode the request arrived with", async () => {
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/get-session",
      {
        headers: { "x-better-auth-forwarded-sec-fetch-mode": "navigate" },
      }
    );
    await handler(request);
    expect(
      headersOf(fetchSpy).get("x-better-auth-forwarded-sec-fetch-mode")
    ).toBeNull();
  });

  it("streams the request body with duplex: half", async () => {
    const { handler, fetchSpy } = setup();
    const request = new Request(
      "https://app.example.com/api/auth/sign-in/email",
      { method: "POST", body: JSON.stringify({ email: "test@example.com" }) }
    );
    await handler(request);
    const init = initOf(fetchSpy);
    expect(init.duplex).toBe("half");
    expect(init.body).toBeDefined();
  });
});
