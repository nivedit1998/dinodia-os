#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { isDeepStrictEqual } = require("node:util");
const { inspectBackupDocument } = require("./recover-store");
const { Store } = require("../src/store");
const FILE = "/var/lib/dinodia-os/dinodia.json";
const EXPECTED = Object.freeze({
  streamFingerprint:"52c971c1d500a1a8", acknowledged:5470, accepted:5471,
  acceptedRequestBodyHash:"d5e30554a12041c8badf5f6bf28d5a15eca64a9ad750518abfa15bc8d7465dad",
});
function inspect() {
  const info=fs.lstatSync(FILE);
  if(!info.isFile()||info.isSymbolicLink()) throw Error("store_not_regular");
  const bytes=fs.readFileSync(FILE), state=JSON.parse(bytes);
  const inventory=inspectBackupDocument(state);
  const o=state.syncOutbox;
  const fingerprint=crypto.createHash("sha256").update(o.streamId).digest("hex").slice(0,16);
  if(fingerprint!==EXPECTED.streamFingerprint||o.acknowledgedSequence!==EXPECTED.acknowledged
    ||o.lastErrorCode!=="hub_sync_stream_reconciliation_required"||o.requestLossRecovery
    ||o.events.find(e=>e.sequence===EXPECTED.accepted)?.type!=="sync.compacted"
    ||o.cloudRevision!==17||o.configurationAppliedRevision!==17) throw Error("incident_checkpoint_changed");
  return {state,info,inventory,sha256:crypto.createHash("sha256").update(bytes).digest("hex")};
}
async function main(action) {
  if(!["--check","--prepare"].includes(action)) throw Error("use_check_or_prepare");
  const current=inspect();
  if(action==="--check") return {preflight:true,areas:current.inventory.areaCount,
    pending:current.inventory.pendingCount,acknowledged:EXPECTED.acknowledged,storeSha256:current.sha256};
  if(process.getuid()!==current.info.uid) throw Error("run_as_existing_store_owner");
  const pid=execFileSync("systemctl",["show","dinodia-os","-p","MainPID","--value"],{encoding:"utf8",timeout:5000}).trim();
  const active=execFileSync("systemctl",["show","dinodia-os","-p","ActiveState","--value"],{encoding:"utf8",timeout:5000}).trim();
  if(pid!=="0"||active!=="inactive") throw Error("stop_os_before_preparing_recovery");
  const store=new Store(FILE);
  const result=await store.prepareSyncRequestLossRecovery({previousStreamId:current.state.syncOutbox.streamId,
    previousAcknowledgedSequence:EXPECTED.acknowledged,previousNextSequence:current.state.syncOutbox.nextSequence,
    serverAcceptedSequence:EXPECTED.accepted,acceptedRequestBodyHash:EXPECTED.acceptedRequestBodyHash});
  const after=JSON.parse(fs.readFileSync(FILE,"utf8"));
  inspectBackupDocument(after);
  if(!isDeepStrictEqual(after.platform.devicePolicies,current.state.platform.devicePolicies)
    ||after.platform.homeId!==current.state.platform.homeId||after.platform.hubInstallId!==current.state.platform.hubInstallId
    ||result.retainedEventCount!==current.inventory.pendingCount) throw Error("post_prepare_continuity_failed_keep_os_stopped");
  return {...result,streamId:undefined,actualCloudReceiptStillRequired:true};
}
if(require.main===module) main(process.argv[2]).then(r=>console.log(JSON.stringify(r))).catch(error=>{
  console.error(`REQUEST_LOSS_RECOVERY_STOPPED code=${error.code||error.message}`);process.exitCode=1;
});
module.exports={inspect};
