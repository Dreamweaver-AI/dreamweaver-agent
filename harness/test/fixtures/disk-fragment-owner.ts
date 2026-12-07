import { createHash } from "node:crypto";
import { DiskNodeFragments } from "../../src/message/disk-node-fragments.js";

const receiver = await DiskNodeFragments.create(process.argv[2]!, 1_048_577);
const bytes = Buffer.alloc(1_048_576, 97);
await receiver.accept({ domainID: "domain", principalID: "worker" }, { transferID: "child", offset: 0,
  total: bytes.length + 1, digest: createHash("sha256").update(bytes).update("z").digest("hex") }, bytes);
process.send!({ directory: receiver.directory });
// The test terminates this process without calling close().
setInterval(() => {}, 1000);
