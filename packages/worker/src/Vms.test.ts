/** Reading the ssh host name out of what `devvm host` prints. */
import { expect, test } from "bun:test";
import { hostFrom, networkFrom } from "./Vms";

test("the sites a VM reached and was refused are read from its network log, each once", () => {
  // The shape devvm 0.1.0's `network log --json` documents
  expect(
    networkFrom({
      events: [
        { event: "tunnel", host: "github.com", port: 443 },
        { event: "forward", host: "api.github.com", port: 443 },
        { event: "tunnel", host: "github.com", port: 443 },
        { event: "intercept", host: "example.com", port: 8443 },
        { event: "blocked", host: "pastebin.com", port: 443 },
        { event: "nix-cache", host: "cache.nixos.org", port: 443 },
      ],
    }),
  ).toEqual({
    visited: ["github.com", "api.github.com", "example.com:8443"],
    refused: ["pastebin.com"],
  });
});

test("the host name is read from devvm's sentence, not its last line", () => {
  // What devvm 0.1.0 prints for a fresh --clone VM, before the Include line is in ~/.ssh/config
  const output = [
    "To reach VMs by name with ssh or VS Code's Remote-SSH, ~/.ssh/config needs this line at the top:",
    "  Include /home/user/.local/share/devvm/ssh_config",
    "Connect with ssh devvm-system-bridge, or with Remote-SSH: Connect to Host in VS Code.",
    "The project folder in the VM is /home/user/.local/state/upkeep/assist/run/system-bridge.",
  ].join("\n");

  expect(hostFrom(output)).toBe("devvm-system-bridge");
});

test("a host name on a line of its own is read too", () => {
  expect(hostFrom("devvm-website\n")).toBe("devvm-website");
});

test("output with no host name gives none", () => {
  expect(hostFrom("The project folder in the VM is /tmp/x.\n")).toBeUndefined();
});
