/** Reading the ssh host name out of what `devvm host` prints. */
import { expect, test } from "bun:test";
import { hostFrom } from "./Vms";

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
