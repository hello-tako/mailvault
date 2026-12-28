import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";

const tempClaim = vi.hoisted(() => vi.fn());
vi.mock("../lib/api", async (orig) => {
  const real = (await orig()) as { api: Record<string, unknown> };
  return { ...real, api: { ...real.api, tempClaim } };
});

import { AuthPortal } from "./AuthPortal";

const session = { authenticated: false, authMode: "unauthenticated", saasRegistrationOpen: true, controlPlaneOnly: false, isOperator: false, user: null, workspace: null, byoc: null } as never;

describe("register page: MailVault Temp claim link", () => {
  afterEach(() => {
    tempClaim.mockReset();
    sessionStorage.clear();
    window.history.replaceState(null, "", "/");
  });

  it("shows the verified name suggestion and keeps it for onboarding", async () => {
    window.history.replaceState(null, "", "/register?src=temp&claim=ticket123");
    tempClaim.mockResolvedValue({ enabled: true, valid: true, local: "mint.otter", locale: "vi", expiresAt: 1 });
    render(<AuthPortal session={session} onAuthenticated={() => undefined} />);
    expect(await screen.findByTestId("temp-claim")).toHaveTextContent("mint.otter");
    expect(tempClaim).toHaveBeenCalledWith("ticket123");
    expect(JSON.parse(sessionStorage.getItem("mailvault-temp-claim") || "{}").local).toBe("mint.otter");
  });

  it("shows nothing when the feature is off, the ticket is bad, or src is not temp", async () => {
    window.history.replaceState(null, "", "/register?src=temp&claim=ticket123");
    tempClaim.mockResolvedValue({ enabled: false });
    const { unmount } = render(<AuthPortal session={session} onAuthenticated={() => undefined} />);
    await waitFor(() => expect(tempClaim).toHaveBeenCalled());
    expect(screen.queryByTestId("temp-claim")).toBeNull();
    unmount();

    tempClaim.mockReset();
    window.history.replaceState(null, "", "/register?claim=ticket123");
    render(<AuthPortal session={session} onAuthenticated={() => undefined} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(tempClaim).not.toHaveBeenCalled();
  });
});
