#!/usr/bin/env node
"use strict";

const { run } = require("../src/zigbeeService");
const { assertNoDockerNetworkOverlap, collectHostNetworks, conflictRows } = require("../src/dockerNetworkGuard");

const TARGET = Object.freeze({
  id: "3b137c17f8c06dc84ba3bf804ebc3e9bf79fcb9e85fc140e966445f2ffca09d2",
  name: "native-v2-658ba2485411a40bc759c660_default",
  driver: "bridge",
  subnet: "192.168.0.0/20",
  gateway: "192.168.0.1",
});

function refuse(code, message) {
  throw Object.assign(new Error(message), { code });
}

async function inspectTarget(runCommand = run) {
  let stdout;
  try {
    ({ stdout } = await runCommand("docker", ["network", "inspect", TARGET.id], { timeoutMs: 10000 }));
  } catch (error) {
    if (/no such network|not found/i.test(String(error?.message || ""))) return null;
    refuse("lan_network_inspect_failed", "Could not inspect the exact reviewed Docker network; no network was changed");
  }
  let networks;
  try { networks = JSON.parse(stdout || "[]"); }
  catch { refuse("lan_network_inspect_invalid", "Docker returned invalid network-inspection JSON; no network was changed"); }
  if (!Array.isArray(networks) || networks.length !== 1) refuse("lan_network_identity_mismatch", "The exact network ID did not resolve to one network");
  const network = networks[0];
  const endpointIds = Object.keys(network?.Containers || {});
  const ipv4 = (network?.IPAM?.Config || []).filter((entry) => String(entry?.Subnet || "").includes("."));
  if (String(network?.Id || "").toLowerCase() !== TARGET.id
    || String(network?.Name || "") !== TARGET.name
    || String(network?.Driver || "") !== TARGET.driver
    || ipv4.length !== 1
    || String(ipv4[0]?.Subnet || "") !== TARGET.subnet
    || String(ipv4[0]?.Gateway || "") !== TARGET.gateway) {
    refuse("lan_network_identity_mismatch", "The network's ID/name/driver/subnet/gateway differ from the reviewed empty router-collision network");
  }
  if (endpointIds.length !== 0) refuse("lan_network_has_endpoints", "The reviewed network now has container endpoints; refusing to disconnect any workload");
  return network;
}

async function inspectHost(runCommand = run) {
  try {
    const [addressResult, routeResult, gatewayResult] = await Promise.all([
      runCommand("ip", ["-j", "-4", "address", "show"], { timeoutMs: 5000 }),
      runCommand("ip", ["-j", "-4", "route", "show", "table", "all"], { timeoutMs: 5000 }),
      runCommand("ip", ["-j", "-4", "route", "get", TARGET.gateway], { timeoutMs: 5000 }),
    ]);
    const addresses = JSON.parse(addressResult.stdout || "[]");
    const routes = JSON.parse(routeResult.stdout || "[]");
    const gatewayRoutes = JSON.parse(gatewayResult.stdout || "[]");
    if (!Array.isArray(addresses) || !Array.isArray(routes) || !Array.isArray(gatewayRoutes)) throw new Error("invalid_json");
    return { addresses, routes, gatewayRoutes };
  } catch {
    refuse("lan_host_inventory_unavailable", "Could not validate current IPv4 addresses/routes and the recorded router address; no network was changed");
  }
}

async function repairLanNetwork({ action, runCommand = run, isRoot = process.getuid?.() === 0 } = {}) {
  if (!isRoot) refuse("lan_network_root_required", "Run the exact LAN network check as root");
  if (!["--check", "--remove"].includes(action)) refuse("lan_network_action_invalid", "Use --check or --remove");
  const network = await inspectTarget(runCommand);
  if (!network) {
    if (action === "--remove") await assertNoDockerNetworkOverlap({ runCommand });
    return { targetNetwork: TARGET.id, alreadyAbsent: true, removed: false };
  }
  const host = await inspectHost(runCommand);
  const hostNetworks = collectHostNetworks(host.addresses, host.routes);
  const overlaps = conflictRows([network], hostNetworks);
  const gatewayOwnedLocally = host.gatewayRoutes.some((route) => route?.type === "local" || route?.dev === "lo");
  const collision = overlaps.length > 0 || gatewayOwnedLocally;
  if (action === "--check") {
    return {
      targetNetwork: TARGET.id,
      name: TARGET.name,
      subnet: TARGET.subnet,
      gateway: TARGET.gateway,
      endpoints: 0,
      overlapsCurrentHost: overlaps.length > 0,
      gatewayRouteIsLocalLoopback: gatewayOwnedLocally,
      removalWouldBeAuthorized: collision,
      removed: false,
    };
  }
  if (!collision) {
    await assertNoDockerNetworkOverlap({ runCommand });
    return { targetNetwork: TARGET.id, present: true, overlapsCurrentHost: false, removed: false, reason: "no-current-host-collision" };
  }
  await runCommand("docker", ["network", "rm", TARGET.id], { timeoutMs: 15000 });
  const verified = await inspectTarget(runCommand);
  if (verified) refuse("lan_network_removal_unverified", "Docker still reports the reviewed network after the exact removal request");
  const after = await inspectHost(runCommand);
  if (after.gatewayRoutes.some((route) => route?.type === "local" || route?.dev === "lo")) {
    refuse("lan_gateway_still_local", "The router address still resolves as a host-local/loopback route after removing the bridge");
  }
  const remainingNetworks = await assertNoDockerNetworkOverlap({ runCommand });
  return { targetNetwork: TARGET.id, removed: true, priorOverlapCount: overlaps.length, ...remainingNetworks };
}

if (require.main === module) {
  repairLanNetwork({ action: process.argv[2] }).then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }).catch((error) => {
    process.stderr.write(`LAN_NETWORK_GUARD_REFUSED code=${String(error.code || "lan_network_failed")} message=${String(error.message || error)}\n`);
    process.exitCode = 1;
  });
}

module.exports = { TARGET, repairLanNetwork };
