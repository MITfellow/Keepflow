import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  api,
  applyDeviceRevoke,
  deviceStatusLabel,
  DeviceListSchema,
  isBlockedInRealMode,
  isDeviceUnauthorized,
  isRealPath,
  RevokeDeviceResultSchema,
  shortFingerprint,
  type Device,
  type DeviceList,
} from "./client";

/**
 * Device registry helpers (C-2): pure reshape/mapping pinned here —
 * routing classification, fingerprint shortening, status labels,
 * 401 → sign-in detection, and the server-confirmed revoke flip.
 * The page itself follows the workspace siblings (TanStack Query +
 * Sheet confirm); there is no component-test harness for pages.
 */

const REAL = "http://127.0.0.1:8080";

function device(overrides: Partial<Device> = {}): Device {
  return {
    deviceId: "11111111-1111-1111-1111-111111111111",
    name: "Studio Mac",
    os: "macOS",
    arch: "arm64",
    coreVersion: "1.2.0",
    publicKeyFingerprint: "0123456789abcdef0123456789abcdef",
    status: "active",
    lastSeenAt: "2026-12-12T09:00:00.000Z",
    createdAt: "2026-12-01T09:00:00.000Z",
    ...overrides,
  };
}

describe("devices routing", () => {
  it("routes list + revoke to the real API and never blocks them in real mode", () => {
    expect(isRealPath("/v1/devices", REAL)).toBe(true);
    expect(isRealPath("/v1/devices/11111111-1111-1111-1111-111111111111/revoke", REAL)).toBe(true);
    expect(isBlockedInRealMode("/v1/devices", REAL)).toBe(false);
    expect(isBlockedInRealMode("/v1/devices/abc/revoke", REAL)).toBe(false);
  });
});

describe("shortFingerprint", () => {
  it("shortens long fingerprints to first 8 … last 4", () => {
    expect(shortFingerprint("0123456789abcdef0123456789abcdef")).toBe("01234567…cdef");
  });

  it("leaves short fingerprints untouched", () => {
    expect(shortFingerprint("abc123")).toBe("abc123");
    expect(shortFingerprint("")).toBe("");
    expect(shortFingerprint("  abcdefghijkl  ")).toBe("abcdefghijkl");
  });
});

describe("deviceStatusLabel", () => {
  it("maps known statuses to plain labels and passes others through", () => {
    expect(deviceStatusLabel("active")).toBe("Active");
    expect(deviceStatusLabel("revoked")).toBe("Revoked");
    expect(deviceStatusLabel("pending")).toBe("pending");
  });
});

describe("DeviceListSchema", () => {
  it("parses the API list shape with and without updatedAt", () => {
    const withUpdated = DeviceListSchema.parse({
      devices: [device({ updatedAt: "2026-12-12T09:00:00.000Z" })],
      total: 1,
    });
    expect(withUpdated.devices[0]?.status).toBe("active");

    const withoutUpdated = DeviceListSchema.parse({ devices: [device()], total: 1 });
    expect(withoutUpdated.devices[0]?.updatedAt).toBeUndefined();
  });

  it("accepts an empty registry", () => {
    expect(DeviceListSchema.parse({ devices: [], total: 0 })).toEqual({ devices: [], total: 0 });
  });

  it("rejects malformed rows", () => {
    expect(() =>
      DeviceListSchema.parse({ devices: [{ name: "No id" }], total: 1 }),
    ).toThrow();
    expect(() =>
      DeviceListSchema.parse({ devices: [{ ...device(), status: "paused" }], total: 1 }),
    ).toThrow();
  });
});

describe("RevokeDeviceResultSchema", () => {
  it("parses the revoke response", () => {
    expect(
      RevokeDeviceResultSchema.parse({ deviceId: "d1", status: "revoked" }),
    ).toEqual({ deviceId: "d1", status: "revoked" });
  });
});

describe("applyDeviceRevoke", () => {
  it("flips only the matching device and does not mutate the input", () => {
    const list: DeviceList = {
      total: 2,
      devices: [device(), device({ deviceId: "d2", name: "Other", status: "revoked" })],
    };
    const next = applyDeviceRevoke(list, { deviceId: list.devices[0]!.deviceId, status: "revoked" });

    expect(next.devices[0]?.status).toBe("revoked");
    expect(next.devices[1]).toEqual(list.devices[1]);
    expect(next.total).toBe(2);
    expect(list.devices[0]?.status).toBe("active"); // input untouched
  });
});

describe("isDeviceUnauthorized", () => {
  it("is true only for ApiError 401 (the sign-in gate signal)", () => {
    expect(isDeviceUnauthorized(new ApiError("permission", 401, "Sign in required."))).toBe(true);
    expect(isDeviceUnauthorized(new ApiError("permission", 403, "Forbidden."))).toBe(false);
    expect(isDeviceUnauthorized(new ApiError("server", 500, "Boom."))).toBe(false);
    expect(isDeviceUnauthorized(new Error("nope"))).toBe(false);
    expect(isDeviceUnauthorized(null)).toBe(false);
    expect(isDeviceUnauthorized(undefined)).toBe(false);
  });
});

describe("api device calls", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(body: unknown, ok = true, status = 200) {
    const fetchMock = vi.fn(async () => ({
      ok,
      status,
      json: async () => body,
    }));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("listDevices GETs /v1/devices and returns the parsed list", async () => {
    const payload = { devices: [device()], total: 1 };
    const fetchMock = stubFetch(payload);

    const res = await api.listDevices();

    expect(res.total).toBe(1);
    expect(res.devices[0]?.name).toBe("Studio Mac");
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>;
    expect(calls[0]?.[0]).toBe("/v1/devices");
  });

  it("revokeDevice POSTs /v1/devices/:id/revoke and returns the revoked result", async () => {
    const fetchMock = stubFetch({ deviceId: "d1", status: "revoked" });

    const res = await api.revokeDevice("d1");

    expect(res).toEqual({ deviceId: "d1", status: "revoked" });
    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit | undefined]>;
    const [url, init] = calls[0] ?? [];
    expect(url).toBe("/v1/devices/d1/revoke");
    expect(init?.method).toBe("POST");
  });

  it("maps a 401 problem response to ApiError permission/401", async () => {
    stubFetch({ error: { message: "Sign in required." } }, false, 401);

    await expect(api.listDevices()).rejects.toMatchObject({
      name: "Error",
      kind: "permission",
      status: 401,
      message: "Sign in required.",
    });
  });
});
