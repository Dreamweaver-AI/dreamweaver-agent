import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate } from "../src/persistence/migrations.js";
import { frameJobInput } from "../src/persistence/index.js";

test("frame job inputs preserve old inline rows and bind new references to their own frame", () => {
  const db = new DatabaseSync(":memory:"); db.exec("PRAGMA foreign_keys=ON");
  try {
    migrate(db, 32);
    db.exec(`INSERT INTO runs(id,principal_id,snapshot_json) VALUES('run-a','alice','null'),('run-b','alice','null');
      INSERT INTO frames(id,run_id,number,input_json,state) VALUES
        ('old','run-a',1,'{"old":true}','open'),('new','run-a',2,'{"new":true}','open'),('other','run-a',3,'{"other":true}','open');
      INSERT INTO driver_jobs(id,run_id,agent_id,agent_version,principal_id,input_json,coordinator_epoch,state)
        VALUES('old','run-a','agent','1','alice','{"old":true}',1,'pending');`);
    migrate(db);
    const old = db.prepare("SELECT * FROM driver_jobs WHERE id='old'").get()!, oldFrame = db.prepare("SELECT * FROM frames WHERE id='old'").get()!;
    assert.equal(old.input_encoding, "inline"); assert.equal(frameJobInput(old, oldFrame), '{"old":true}');
    db.exec(`INSERT INTO driver_jobs(id,run_id,agent_id,agent_version,principal_id,input_json,coordinator_epoch,state,input_encoding)
      VALUES('new','run-a','agent','1','alice','null',1,'pending','frame-ref-v1');
      INSERT INTO finalize_jobs(id,run_id,agent_id,agent_version,principal_id,input_json,coordinator_epoch,state,input_encoding)
      VALUES('new','run-a','agent','1','alice','null',1,'pending','frame-ref-v1');`);
    const frame = db.prepare("SELECT * FROM frames WHERE id='new'").get()!;
    for (const table of ["driver_jobs", "finalize_jobs"]) {
      const job = db.prepare(`SELECT * FROM ${table} WHERE id='new'`).get()!;
      assert.equal(frameJobInput(job, frame), '{"new":true}');
      assert.equal(frameJobInput({ ...job, input_encoding: undefined }, frame), null);
      assert.equal(frameJobInput({ ...job, input_json: '"forged"' }, frame), null);
      assert.equal(frameJobInput(job, { ...frame, run_id: "run-b" }), null);
      assert.throws(() => db.prepare(`UPDATE ${table} SET input_encoding='inline' WHERE id='new'`).run());
    }
    assert.throws(() => db.exec(`INSERT INTO driver_jobs(id,run_id,agent_id,agent_version,principal_id,input_json,coordinator_epoch,state,input_encoding)
      VALUES('other','run-b','agent','1','alice','null',1,'pending','frame-ref-v1')`), /invalid driver frame input reference/);
    assert.throws(() => db.exec(`INSERT INTO finalize_jobs(id,run_id,agent_id,agent_version,principal_id,input_json,coordinator_epoch,state,input_encoding)
      VALUES('other','run-a','agent','1','alice','{"wrong":true}',1,'pending','frame-ref-v1')`), /invalid finalize frame input reference/);
  } finally { db.close(); }
});
