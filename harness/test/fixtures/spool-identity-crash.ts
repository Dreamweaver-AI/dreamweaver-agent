import { DatabaseSync } from "node:sqlite";
import { ReportSpool } from "../../src/capacity/report-spool.js";

// Terminate only after the staging manifest and first bounded identity chunk
// have each committed. The parent verifies recovery from the actual database.
const exec = DatabaseSync.prototype.exec; let commits = 0;
DatabaseSync.prototype.exec = function(sql: string) {
  const result = exec.call(this, sql);
  if (sql === "COMMIT" && ++commits === 2) process.exit(73);
  return result;
};
new ReportSpool(process.argv[2]!, 500_000, { domainID: "domain", principalID: "worker" }, `node-${"n".repeat(150_000)}`);
throw new Error("identity fault point was not reached");
