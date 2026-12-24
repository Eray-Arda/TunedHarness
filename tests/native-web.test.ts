import { describe, expect, it } from "vitest";
import { isPublicIPv4, publicWebUrl } from "../src/runtime/native-web.js";
describe("native public web policy", () => {
  it("rejects loopback, private, link-local, multicast, and special purpose addresses", () => {
    for (const address of ["0.0.0.0", "127.0.0.1", "10.3.4.5", "172.16.0.1", "192.168.0.1", "169.254.169.254", "100.64.2.1", "192.0.2.1", "224.0.0.1", "::1"]) {
      expect(isPublicIPv4(address)).toBe(false);
    }
    expect(isPublicIPv4("8.8.8.8")).toBe(true);
  });
  it("rejects non-web schemes, credentials, private literals and custom ports", () => {
    for (const url of ["file:///etc/passwd", "https://user:pass@example.com", "http://127.0.0.1", "http://2130706433", "http://[::1]/", "https://localhost", "https://a.internal", "https://example.com:9999"]) {
      expect(() => publicWebUrl(url)).toThrow();
    }
    expect(publicWebUrl("https://example.com/foo").hostname).toBe("example.com");
  });
});
