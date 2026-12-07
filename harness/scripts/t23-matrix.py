"""Finite additional T23 scenarios. Called only by verify-t23.py.

Every ordering decision uses a real HTTP receipt, held data-path message, completed
claim, or observed SDK abort. Polls have deadlines; sleeps are polling backoff only.
"""
import time
import uuid
from urllib.parse import urlparse


def wait(read, label, seconds=16):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(0.025)
    raise TimeoutError(label)


def run(scenario, c):
    caller, target, coordinator, provider = (c[key] for key in ["caller", "target", "coordinator", "provider"])
    target_proxy, effect_proxy = c["target_proxy"], c["effect_proxy"]
    processes, tokens = c["processes"], c["tokens"]
    evidence = {"scenario": scenario, "topology": "Windows caller/origin; Linux coordinator, target, effect provider" if c["remote"] else "local fixture validation"}

    def state():
        return coordinator.call("snapshot")

    def run_view(run_id):
        return caller.call("getRun", {"runID": run_id})

    def action(action_id):
        return caller.call("getAction", {"actionID": action_id})

    def actions(run_id):
        return caller.call("listActions", {"runID": run_id})["items"]

    def settled(run_id):
        return wait(lambda: (value if (value := run_view(run_id))["outcome"] else None), "Run completion")

    def event(actor, kind, predicate=lambda value: True, seconds=16):
        return wait(lambda: next((value for value in actor.events if value.get("event") == kind and predicate(value)), None),
                    actor.name + ": " + kind, seconds)

    def submit():
        request = {"requestKey": "t23-" + scenario, "agent": {"id": "t23.parent", "version": "1"},
                   "input": "value-" + scenario, "config": {"fixed": "parent-1"},
                   "limits": {"maxActions": 2, "maxDepth": 1, "maxFrames": 2}}
        evidence["request"] = request
        c["save"](c["output"] / "request.json", request)
        receipt = caller.call("submit", request)
        remote = wait(lambda: next(iter(actions(receipt["runID"])), None), "unique child mapping")
        evidence.update({"request": request, "receipt": receipt, "remoteActionBefore": remote})
        return receipt["runID"], remote

    def child_effect(remote):
        return wait(lambda: next(iter(actions(remote["remoteRunID"])), None), "child Capacity Action")

    def hold_effect(mode="hold-response"):
        effect_proxy.call("arm", {"mode": mode, "method": "POST", "path": "/effects", "hits": 1, "delayMs": 18000})

    def claim_barrier(node_id="t23-target"):
        token = uuid.uuid4().hex
        coordinator.call("armClaim", {"nodeID": node_id, "token": token})
        value = event(coordinator, "claim-completed", lambda value: value["token"] == token)
        assert value["params"]["actionAvailable"] is True
        assert value["value"]["assignment"] is None, value
        return value

    def replacement(name, no_policy=False):
        return c["start"](name, "target", {"endpoint": processes["coordinator"]["endpoint"],
            "provider": c["provider_endpoint"], "token": tokens["target"], "nodeID": "t23-replacement", "noPolicy": no_policy}, c["remote"])

    def verify_mapping(root_id, remote):
        assert len(actions(root_id)) == 1
        current = action(remote["id"])
        assert current["remoteRunID"] == remote["remoteRunID"]
        child = run_view(remote["remoteRunID"])
        assert child["parentActionID"] == remote["id"] and child["agent"] == {"id": "t23.child", "version": "1"}
        assert child["config"] == {"child": "fixed-1"}
        rows = state()
        assert len(rows["remote_run_links"]) == 1 and len(rows["runs"]) == 2
        assert caller.call("getRunByRequestKey", {"requestKey": evidence["request"]["requestKey"]})["id"] == root_id
        assert caller.call("submit", evidence["request"]) == evidence["receipt"]
        evidence.update({"root": run_view(root_id), "remoteAction": current, "child": child, "state": rows})

    try:
        if scenario == "policy":
            target_proxy.call("arm", {"mode": "hold-response", "method": "claim", "assignment": "validation",
                "targetID": "t23.effect", "phase": "admission", "hits": 1, "delayMs": 18000})
            root_id, remote = submit()
            held = event(target_proxy, "response.held")
            assignment = held["returned"]["result"]["assignment"]
            before = state()
            old_round = next(row for row in before["prepare_rounds"] if row["id"] == assignment["roundID"])
            assert actions(remote["remoteRunID"]) == [] and provider.call("records")["requests"] == []
            target.kill()
            missing = replacement("target-missing-policy", True)
            assert "policy:t23.target-policy@1" not in missing.info["assembly"]
            blocked = wait(lambda: (value if (value := run_view(remote["remoteRunID"]))["blocked"] else None), "original policy prepare deadline", 16)
            assert blocked["blocked"]["code"] == "VERSION_UNAVAILABLE", blocked
            expired_state = state()
            assert next(row for row in expired_state["prepare_rounds"] if row["id"] == old_round["id"])["deadline_at"] == old_round["deadline_at"]
            assert actions(remote["remoteRunID"]) == [] and provider.call("records")["requests"] == []
            missing.close()
            restored = replacement("target-policy-restored")
            barrier = claim_barrier("t23-replacement")
            assert run_view(remote["remoteRunID"])["blocked"]["code"] == "VERSION_UNAVAILABLE"
            resume = c["admin"].call("resumeRun", {"requestKey": "t23-policy-explicit-resume", "runID": blocked["id"],
                "expectedRevision": run_view(blocked["id"])["revision"],
                "evidence": {"restoredPolicy": {"id": "t23.target-policy", "version": "1"}, "nodePID": restored.info["pid"]}})
            completed = settled(root_id)
            assert completed["outcome"]["kind"] == "succeeded"
            after = state()
            assert next(row for row in after["prepare_rounds"] if row["id"] == old_round["id"])["deadline_at"] == old_round["deadline_at"]
            original_frame = next(row for row in before["frames"] if row["run_id"] == remote["remoteRunID"])
            assert next(row for row in after["frames"] if row["id"] == original_frame["id"])["input_json"] == original_frame["input_json"]
            assert child_effect(remote)["request"]["policies"] == [{"ref": {"id": "t23.target-policy", "version": "1"}, "config": {"fixed": "policy-1"}}]
            target_proxy.call("restore")
            evidence.update({"heldValidation": held, "originalRound": old_round, "expiredState": expired_state,
                             "restoredClaimBarrier": barrier, "resume": resume})
        elif scenario in ["partition-valid", "partition-expired"]:
            hold_effect("hold-request")
            root_id, remote = submit()
            event(effect_proxy, "request.held")
            effect = child_effect(remote)
            old_attempt = effect["latestAttempt"]["id"]
            assert provider.call("records")["requests"] == []
            target_proxy.call("arm", {"mode": "interrupt", "method": "*", "path": "/v1/node", "hits": 10000})
            blocked_link = event(target_proxy, "request.interrupted")
            # Release an already-sent effect request while the coordinator path
            # is demonstrably blocked. Then retain the real provider response.
            hold_effect("hold-response")
            effect_proxy.call("release", "request")
            held = event(effect_proxy, "response.held")
            independent = provider.call("records")
            assert len(independent["requests"]) == len(independent["effects"]) == 1
            assert held["at"] >= blocked_link["at"]
            before = state()
            if scenario == "partition-valid":
                assert not any(value.get("event") == "context-aborted" for value in target.events)
                high_water = max(value.get("sequence", 0) for value in target_proxy.events)
                target_proxy.call("restore")
                verification = event(target_proxy, "response.forwarded", lambda value: value.get("sequence", 0) > high_water
                    and value.get("method") in ["renewLease", "verifyLease"] and value.get("grant", {}).get("attemptID") == old_attempt
                    and value.get("returned", {}).get("ok") is True)
                effect_proxy.call("release", "response")
                assert settled(root_id)["outcome"]["kind"] == "succeeded"
                latest = action(effect["id"])
                assert latest["latestAttempt"]["id"] == old_attempt and latest["latestObservation"]["acceptedAsOutcome"]
                evidence["revalidation"] = verification
            else:
                aborted = event(target, "context-aborted", lambda value: value["attemptID"] == old_attempt, 13)
                old_lease = next(row for row in before["business_leases"] if row["attempt_id"] == old_attempt)
                # Check actual coordinator wall time, then restart with this
                # already-expired lease. No clock jump or restart grace period.
                def expired_on_coordinator():
                    rows = state()
                    return rows if coordinator.last_reply["at"] >= old_lease["expires_at"] else None
                expired_before_restart = wait(expired_on_coordinator, "original lease expiry", 2)
                old_endpoint = processes["coordinator"]["endpoint"]
                coordinator.kill()
                coordinator = c["start"]("coordinator-expired-restarted", "host", {"directory": c["data"], **tokens,
                    "port": urlparse(old_endpoint).port}, c["remote"])
                after_restart = state()
                assert after_restart["domain"][0]["domain_id"] == expired_before_restart["domain"][0]["domain_id"]
                assert after_restart["domain"][0]["coordinator_epoch"] == expired_before_restart["domain"][0]["coordinator_epoch"] + 1
                assert next(row for row in after_restart["business_leases"] if row["attempt_id"] == old_attempt)["expires_at"] == old_lease["expires_at"]
                new_target = replacement("target-replacement")
                authoritative = wait(lambda: (value if (value := action(effect["id"]))["outcome"] else None), "replacement reconciles", 5)
                assert authoritative["latestAttempt"]["id"] != old_attempt
                assert authoritative["executionCount"] == 1
                authority_id = authoritative["outcomeObservationID"]
                assert settled(root_id)["outcome"]["kind"] == "succeeded"
                target_proxy.call("restore")
                effect_proxy.call("release", "response")
                late = wait(lambda: (value if (value := action(effect["id"]))["latestObservation"]
                    and value["latestObservation"]["attemptID"] == old_attempt else None), "old late observation", 5)
                assert late["latestObservation"]["acceptedAsOutcome"] is False and late["outcomeObservationID"] == authority_id
                assert not any(value.get("event") == "effect" for value in new_target.events)
                evidence.update({"oldAbort": aborted, "expiredBeforeRestart": expired_before_restart,
                                 "afterExpiredRestart": after_restart, "replacementAuthority": authoritative, "late": late})
            evidence.update({"blockedCoordinatorLink": blocked_link, "reachableEffectLink": held,
                             "independentDuringPartition": independent, "beforeRecovery": before})
        elif scenario == "restart":
            hold_effect()
            root_id, remote = submit()
            held = event(effect_proxy, "response.held")
            effect = child_effect(remote)
            old_attempt = effect["latestAttempt"]["id"]
            before = state()
            old_endpoint = processes["coordinator"]["endpoint"]
            coordinator.kill()
            try:
                run_view(root_id)
                raise AssertionError("Read unexpectedly succeeded while coordinator was down")
            except RuntimeError as error:
                assert getattr(error, "info", {}).get("code") == "TRANSPORT_UNCERTAIN", str(error)
                evidence["disconnectedRead"] = error.info
            coordinator = c["start"]("coordinator-restarted", "host", {"directory": c["data"], **tokens,
                "port": urlparse(old_endpoint).port}, c["remote"])
            high_water = max(value.get("sequence", 0) for value in target_proxy.events)
            verified = event(target_proxy, "response.forwarded", lambda value: value.get("sequence", 0) > high_water
                and value.get("method") in ["renewLease", "verifyLease"] and value.get("grant", {}).get("attemptID") == old_attempt
                and value.get("returned", {}).get("ok") is True)
            assert not any(value.get("event") == "context-aborted" for value in target.events)
            effect_proxy.call("release", "response")
            assert settled(root_id)["outcome"]["kind"] == "succeeded"
            after = state()
            assert before["domain"][0]["domain_id"] == after["domain"][0]["domain_id"]
            assert after["domain"][0]["coordinator_epoch"] == before["domain"][0]["coordinator_epoch"] + 1
            assert processes["coordinator"]["databasePath"] == processes["coordinator-restarted"]["databasePath"]
            assert len(after["business_attempts"]) == 1 and action(effect["id"])["latestAttempt"]["id"] == old_attempt
            assert not any(value.get("event") == "node-error" and value.get("code") == "EXECUTION_FENCED" for value in target.events)
            evidence.update({"heldEffect": held, "beforeRestart": before, "revalidation": verified})
        elif scenario in ["cancel-before-claim", "cancel-late"]:
            if scenario == "cancel-before-claim":
                target_proxy.call("arm", {"mode": "hold-response", "method": "claim", "assignment": "run",
                    "targetID": "t23.child", "hits": 1, "delayMs": 18000})
            else:
                hold_effect()
            root_id, remote = submit()
            held = event(target_proxy if scenario == "cancel-before-claim" else effect_proxy, "response.held")
            before = state()
            if scenario == "cancel-before-claim":
                assert provider.call("records")["requests"] == [] and len(before["business_attempts"]) == 0
            else:
                effect = child_effect(remote)
                assert len(provider.call("records")["effects"]) == 1
            cancelled = caller.call("requestCancel", {"requestKey": "t23-cancel-" + scenario,
                "runID": root_id, "reason": "parent cancellation committed first"})
            assert settled(root_id)["outcome"]["kind"] == "cancelled"
            assert settled(remote["remoteRunID"])["outcome"]["kind"] == "cancelled"
            if scenario == "cancel-before-claim":
                target_proxy.call("release", "response")
            else:
                effect_proxy.call("release", "response")
                late = wait(lambda: (value if (value := action(effect["id"]))["latestObservation"]
                    and value["latestObservation"]["result"] and value["latestObservation"]["result"]["kind"] == "succeeded" else None), "cancelled late success")
                assert late["outcome"]["kind"] == "cancelled" and late["latestObservation"]["acceptedAsOutcome"] is False
                evidence["late"] = late
            barrier = claim_barrier()
            after = state()
            assert len(after["business_attempts"]) == (0 if scenario == "cancel-before-claim" else 1)
            assert not any(value.get("event") == "reconcile" for value in target.events)
            if scenario == "cancel-before-claim":
                assert not any(value.get("event") == "driver" for value in target.events)
                assert actions(remote["remoteRunID"]) == []
            assert action(remote["id"])["outcome"]["kind"] == "cancelled"
            evidence.update({"heldDelivery": held, "beforeCancel": before, "cancel": cancelled, "completedClaimBarrier": barrier})
        else:
            raise ValueError("Unknown finite scenario")
        verify_mapping(root_id, remote)
        records = provider.call("records")
        expected = 0 if scenario == "cancel-before-claim" else 1
        assert len(records["requests"]) == len(records["effects"]) == expected
        evidence.update({"provider": records, "targetTraffic": target_proxy.call("records"), "effectTraffic": effect_proxy.call("records"), "passed": True})
        return [scenario]
    finally:
        c["save"](c["output"] / "evidence.json", evidence)
