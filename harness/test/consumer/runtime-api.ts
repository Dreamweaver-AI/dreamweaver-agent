import { startCoordinator, StaticAuthentication, type Coordinator, type CoordinatorOptions, type CoordinatorInspection,
  type StaticCredential, type PrincipalGrant } from "@dreamweaver_ai/agent/runtime";

export async function host(databasePath: string): Promise<void> {
  const grant: PrincipalGrant = { principalID: "caller", roles: ["client"], operations: ["client.getRun"], definitions: [] };
  const credentials: StaticCredential[] = [{ token: "host-supplied-token", grant }];
  const options: CoordinatorOptions = { databasePath, authentication: new StaticAuthentication(credentials), host: "127.0.0.1", port: 0 };
  const coordinator: Coordinator = await startCoordinator(options);
  const inspection: CoordinatorInspection = coordinator.inspectRecovery();
  void inspection; void coordinator.endpoint;
  await coordinator.close();
}

function privateOptions(options: CoordinatorOptions): void {
  // @ts-expect-error Test-only transport flags are not part of the public runtime API.
  void startCoordinator(options, { enableBoundReportTransfer: true });
}
void privateOptions;
