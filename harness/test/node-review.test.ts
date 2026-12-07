import assert from "node:assert/strict";
import { test } from "node:test";
import { connectHarness } from "@dreamweaver_ai/agent/harness";
import { nodeCredentials, nodeRPC, nodesFixture, payload, registration, rejects, seedRound } from "./fixtures/node.js";
import { barrier } from "./fixtures/control.js";

test("revoked subjects at the head of a bounded claim scan do not starve a later eligible job", async t => {
  const fixture = await nodesFixture(t);
  const credentials = nodeCredentials();
  fixture.auth.replace([...credentials, { token: "bob-token", grant: { ...credentials[0]!.grant, principalID: "bob" } }]);
  for (let i = 0; i < 64; i++) {
    seedRound(fixture.databasePath, fixture.observer, fixture.clock.now(), {
      jobID: `a-revoked-${String(i).padStart(2, "0")}`, payload: payload({ principalID: "bob" }),
    });
  }
  const expected = seedRound(fixture.databasePath, fixture.observer, fixture.clock.now(), { jobID: "z-eligible" });
  fixture.auth.replace(credentials);
  const session = fixture.track(await connectHarness({ endpoint: fixture.endpoint, tokenProvider: () => "worker-token" }));
  const registrationRequest = registration();
  await nodeRPC(fixture.endpoint, session.binding, "register", registrationRequest);
  let assigned = false;
  // Bounded scans may advance a persistent cursor between claims; they must make progress.
  for (let i = 0; i < 3; i++) {
    const result = await nodeRPC(fixture.endpoint, session.binding, "claim", { nodeID: registrationRequest.nodeID,
      incarnation: registrationRequest.incarnation, claimRequestID: `bounded-scan-${i}` });
    if (result.assignment) {
      assert(!("action" in result.assignment));
      assert.equal(result.assignment.jobID, expected.jobID);
      assigned = true;
      break;
    }
  }
  assert(assigned, "an eligible job behind revoked subjects must eventually be allocated");
});

test("a report cannot be accepted when its assignment expires between use-case preparation and the atomic commit", async t => {
  const fixture = await nodesFixture(t);
  const session = fixture.track(await connectHarness({ endpoint: fixture.endpoint, tokenProvider: () => "worker-token" }));
  const registrationRequest = registration();
  await nodeRPC(fixture.endpoint, session.binding, "register", registrationRequest);
  const job = seedRound(fixture.databasePath, fixture.observer, fixture.clock.now());
  const { assignment } = await nodeRPC(fixture.endpoint, session.binding, "claim", { nodeID: registrationRequest.nodeID,
    incarnation: registrationRequest.incarnation, claimRequestID: "deadline-claim" });
  assert(assignment);
  assert(!("action" in assignment));
  const initial = fixture.clock.now;
  let calls = 0;
  // The first reading prepares the use case; the next reading timestamps the atomic commit.
  // This deterministic boundary also represents JSON compilation or write-lock wait delay.
  fixture.clock.now = () => ++calls === 1 ? initial() : assignment.deadlineAt + 1;
  await assert.rejects(nodeRPC(fixture.endpoint, session.binding, "report", { nodeID: registrationRequest.nodeID,
    incarnation: registrationRequest.incarnation, assignment, conclusion: { valid: true, issue: null } }),
  error => rejects("EXECUTION_FENCED")(error) || rejects("REVISION_CONFLICT")(error));
  assert.equal(fixture.observer.query("SELECT state FROM validation_jobs WHERE id=?", [job.jobID])[0]!.state, "assigned");
  assert.equal(fixture.observer.query("SELECT count(*) n FROM history WHERE type=?", ["validation.reported"])[0]!.n, 0);
});

test("worker definition revocation while a claim scan yields prevents allocation and its receipt", async t => {
  const fixture = await nodesFixture(t);
  const credentials = nodeCredentials();
  fixture.auth.replace([...credentials, { token: "bob-token", grant: { ...credentials[0]!.grant, principalID: "bob" } }]);
  for (let i = 0; i < 64; i++) seedRound(fixture.databasePath, fixture.observer, fixture.clock.now(), {
    jobID: `a-revoked-${String(i).padStart(2, "0")}`, payload: payload({ principalID: "bob" }),
  });
  const eligible = seedRound(fixture.databasePath, fixture.observer, fixture.clock.now(), { jobID: "z-eligible" });
  fixture.auth.replace(credentials);
  const session = fixture.track(await connectHarness({ endpoint: fixture.endpoint, tokenProvider: () => "worker-token" }));
  const registrationRequest = registration();
  await nodeRPC(fixture.endpoint, session.binding, "register", registrationRequest);
  const scan = barrier();
  const authorize = fixture.auth.authorizePrincipal.bind(fixture.auth);
  let inspected = 0;
  fixture.auth.authorizePrincipal = (...args) => {
    if (args[0] === "bob" && ++inspected === 64) void scan.gate();
    authorize(...args);
  };
  const pending = assert.rejects(nodeRPC(fixture.endpoint, session.binding, "claim", { nodeID: registrationRequest.nodeID,
    incarnation: registrationRequest.incarnation, claimRequestID: "scan-revoked-worker" }), rejects("FORBIDDEN"));
  await scan.reached;
  fixture.auth.replace(credentials.map(entry => entry.token === "worker-token" ? { ...entry, grant: { ...entry.grant, definitions: [] } } : entry));
  scan.release();
  await pending;
  assert.equal(fixture.observer.query("SELECT state FROM validation_jobs WHERE id=?", [eligible.jobID])[0]!.state, "pending");
  assert.equal(fixture.observer.query("SELECT count(*) n FROM history WHERE type=?", ["validation.claimed"])[0]!.n, 0);
});
