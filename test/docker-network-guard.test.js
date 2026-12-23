const test = require("node:test");
const assert = require("node:assert/strict");
const { assertNoDockerNetworkOverlap, collectHostNetworks, conflictRows, parseIPv4Cidr } = require("../src/dockerNetworkGuard");
const { TARGET, repairLanNetwork } = require("../scripts/repair-lan-network");

const hostAddresses = (ip, prefix = 24) => [{
  ifname: "eth0",
  addr_info: [{ family: "inet", local: ip, prefixlen: prefix }],
}];
const dockerNetwork = (subnet, gateway, id = "deadbeef") => ({
  Id: id,
  Name: `network-${id}`,
  Driver: "bridge",
  IPAM: { Config: [{ Subnet: subnet, Gateway: gateway }] },
  Containers: {},
});

test("IPv4 CIDR parsing handles host routes and rejects malformed addresses", () => {
  assert.equal(parseIPv4Cidr("192.168.0.0/20").prefix, 20);
  assert.equal(parseIPv4Cidr("192.168.0.1/33"), null);
  assert.equal(parseIPv4Cidr("999.0.0.1/24"), null);
  assert.equal(parseIPv4Cidr("192.168.1.0/24").first, parseIPv4Cidr("192.168.1.20/24").first);
});

test("the old 192.168.0.0/20 bridge is detected against the LAN even when its bridge interface is link-down", () => {
  const docker = dockerNetwork("192.168.0.0/20", "192.168.0.1", "3b137c17f8c0");
  const addresses = hostAddresses("192.168.0.110");
  addresses.push({ ifname: "br-3b137c17f8c0", operstate: "DOWN", addr_info: [{ family: "inet", local: "192.168.0.1", prefixlen: 20 }] });
  const hosts = collectHostNetworks(addresses, [{ dst: "192.168.0.0/24", dev: "eth0" }]);
  const conflicts = conflictRows([docker], hosts);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].interface, "eth0");
});

test("overlap guard allows a non-overlapping current LAN and an unrelated VPN route", async () => {
  const rows = new Map([
    ["ip -j -4 address show", JSON.stringify(hostAddresses("10.12.0.22"))],
    ["ip -j -4 route show table all", JSON.stringify([{ dst: "10.12.0.0/24", dev: "eth0" }, { dst: "172.30.0.0/16", dev: "tun0" }])],
    ["network ls --no-trunc --format {{.ID}}", "deadbeef"],
    ["network inspect deadbeef", JSON.stringify([dockerNetwork("192.168.0.0/20", "192.168.0.1")])],
  ]);
  const result = await assertNoDockerNetworkOverlap({ runCommand: async (_command, args) => ({ stdout: rows.get(args.join(" ")) || "" }) });
  assert.deepEqual(result, { safe: true, networksChecked: 1 });
});

test("overlap guard rejects conflicts with routed VPN ranges and other Docker IPAM pools", async () => {
  const networks = [dockerNetwork("10.30.0.0/16", "10.30.0.1", "a"), dockerNetwork("10.30.1.0/24", "10.30.1.1", "b")];
  const runCommand = async (_command, args) => {
    const key = args.join(" ");
    if (key === "-j -4 address show") return { stdout: JSON.stringify(hostAddresses("192.168.10.2")) };
    if (key === "-j -4 route show table all") return { stdout: JSON.stringify([{ dst: "10.30.0.0/16", dev: "tun0" }]) };
    if (key === "network ls --no-trunc --format {{.ID}}") return { stdout: "a\nb" };
    if (key === "network inspect a") return { stdout: JSON.stringify([networks[0]]) };
    if (key === "network inspect b") return { stdout: JSON.stringify([networks[1]]) };
    throw new Error(`unexpected command ${key}`);
  };
  await assert.rejects(assertNoDockerNetworkOverlap({ runCommand }), (error) => error.code === "docker_network_lan_overlap");
});

test("exact LAN repair removes only the reviewed empty bridge and validates remaining allocations", async () => {
  let present = true;
  const commands = [];
  const network = { ...dockerNetwork(TARGET.subnet, TARGET.gateway, TARGET.id), Name: TARGET.name, Driver: "bridge" };
  const runCommand = async (command, args) => {
    const key = `${command} ${args.join(" ")}`;
    commands.push(key);
    if (key === `docker network inspect ${TARGET.id}`) {
      if (!present) throw new Error("Error response from daemon: network not found");
      return { stdout: JSON.stringify([network]) };
    }
    if (key === "ip -j -4 address show") return { stdout: JSON.stringify(hostAddresses("192.168.0.110")) };
    if (key === "ip -j -4 route show table all") return { stdout: JSON.stringify([{ dst: "192.168.0.0/24", dev: "eth0" }]) };
    if (key === "ip -j -4 route get 192.168.0.1") return { stdout: JSON.stringify([{ dst: "192.168.0.1", dev: "eth0", gateway: "192.168.0.1" }]) };
    if (key === `docker network rm ${TARGET.id}`) { present = false; return { stdout: TARGET.id }; }
    if (key === "docker network ls --no-trunc --format {{.ID}}") return { stdout: "" };
    throw new Error(`unexpected command ${key}`);
  };
  const result = await repairLanNetwork({ action: "--remove", runCommand, isRoot: true });
  assert.equal(result.removed, true);
  assert.equal(present, false);
  assert.equal(commands.filter((command) => command === `docker network rm ${TARGET.id}`).length, 1);
  assert.equal(commands.some((command) => command.includes("prune")), false);
});

test("exact LAN repair refuses a changed network or any live endpoint", async () => {
  const withEndpoint = { ...dockerNetwork(TARGET.subnet, TARGET.gateway, TARGET.id), Name: TARGET.name, Containers: { container1: {} } };
  await assert.rejects(repairLanNetwork({ action: "--remove", runCommand: async () => ({ stdout: JSON.stringify([withEndpoint]) }), isRoot: true }), (error) => error.code === "lan_network_has_endpoints");
  const changed = { ...dockerNetwork("192.168.0.0/16", "192.168.0.1", TARGET.id), Name: TARGET.name };
  await assert.rejects(repairLanNetwork({ action: "--remove", runCommand: async () => ({ stdout: JSON.stringify([changed]) }), isRoot: true }), (error) => error.code === "lan_network_identity_mismatch");
});

test("exact LAN repair requires root and refuses unsupported actions", async () => {
  await assert.rejects(repairLanNetwork({ action: "--remove", runCommand: async () => ({ stdout: "" }), isRoot: false }), (error) => error.code === "lan_network_root_required");
  await assert.rejects(repairLanNetwork({ action: "--force", runCommand: async () => ({ stdout: "" }), isRoot: true }), (error) => error.code === "lan_network_action_invalid");
});
