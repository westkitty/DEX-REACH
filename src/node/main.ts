import { pathToFileURL } from 'node:url';
import {NativeCompatibilityAdapter} from './adapters/native-compatibility.js';
import { boundedAdmissionMs, MAX_ADMISSION_MS } from '../shared/request-deadlines.js';
import { acquireTaskAdmission, waitingStatusWriter } from './task-admission.js';
import { persistTaskFailure, persistProcessExitFailure } from './task-failure.js';
import { ProcessExitError, assertProcessSucceeded } from '../shared/process-outcome.js';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { isReplayableRead, savePrivateReadDescriptor, loadVerifiedPrivateReadDescriptor, discardPrivateReadDescriptor, discardPrivateReadIfClosed } from './private-read-recovery.js';
import { RecoveryCoordinatorUnavailableError, retryCoordinatorRecovery, bootReadStopState } from './boot-read-retry.js';
import { withFileLock, withLockPatience } from '../shared/state-io.js';
import { requiredCapabilities, requestPaths } from '../shared/capabilities.js';
import { parseRepoInspection } from '../shared/repo-inspection.js';
import WebSocket from 'ws';
import path from 'node:path';
import { DesktopCommanderAdapter } from './adapters/desktop-commander.js';
import { loadNodeConfig } from './config.js';
import { ResultStore } from './result-store.js';
import { nativeCall, createCheckpoint, defaultCwd } from './native.js';
import { secretInjectionRefusal } from '../shared/secrets.js';
import { executionFingerprint } from '../shared/fingerprint.js';
import { toolGuard, pathAllowed } from '../shared/security.js';
import { assertExecutionIdentityExpectation, assertExecutionIdentityStable, executionIdentityHash, parseExecutionIdentityExpectation } from '../shared/execution-identity.js';
import { collectNodeTrustReport } from './trust-report.js';
import { AuditLog } from '../shared/audit.js';
import {
  REACH_PROTOCOL_VERSION,
  REACH_PROTOCOL_V1,
  REACH_PROTOCOL_V2,
  REACH_DURABLE_TASK_CAPABILITY,
  type AccessSnapshot,
  type GatewayRequest,
  type GatewayResponse,
  type NodeHello,
  type NodeStatus,
  type ProtocolHelloAck,
  type ReachCapability as ProtocolReachCapability,
  type ReachProtocolVersion,
  type TaskProgressEvent,
  type SchedulerSnapshot,
  type RequestActor,
  type ReachProfile
} from '../shared/protocol.js';
import { loadLocalSecrets, stateDir } from '../shared/local-env.js';
import { authorizeOperation, authorizeTaskControl, loadAccessState, reserveOperation, snapshot } from '../shared/access.js';
import { releaseBudgetConcurrency } from '../shared/budget-usage.js';
import { createCapabilityRequest } from '../shared/capability-requests.js';
import type { ReachCapability } from '../shared/capabilities.js';
import { appendReceipt, listReceipts } from '../shared/receipts.js';
import { consumePlan, createPlan, hashValue, sweepExpiredPlans } from '../shared/plans.js';
import { writeRuntimeStatus } from './runtime-status.js';
import { DEX_REACH_VERSION } from '../shared/version.js';
import { checkpointStrategyFor, plannableOperations } from '../shared/operations.js';
import { workspaceSafeOperationRefusal, workspaceSafeToolRefusal } from '../shared/profiles.js';
import { AdapterRegistry, remoteAdapterToolRefusal } from '../shared/adapter-contract.js';
import { childSpan, enqueueSpan, flushTraces, traceContextFrom, type ReachTraceContext } from '../shared/trace.js';
import { loadTransportKeys } from './transport-keys.js';
import { coordinatedAcquire, coordinatedCancel, coordinatedHeartbeat, coordinatedRelease, coordinatedStatus } from '../coordinator/client.js';
import { HEARTBEAT_INTERVAL_MS, redactWorkStatusForShare, type WorkRequest } from '../shared/work-coordinator.js';
import { encodeAuthorizationProof, expectedProofDefaults, signNodeProof } from '../shared/node-transport-auth.js';
import { workspaceWorkerEligible, workspaceWorkerExecute, workspaceWorkerRootsHash } from '../shared/workspace-worker.js';
import { TaskEventLog } from '../shared/task-events.js';
import { taskStreamPage } from '../shared/task-stream.js';
import { NodeTaskStore } from './task-store.js';
import { classifyFailure, classifyOperationSafety, defaultAttemptBudget, decideExistingTask, deriveIdempotencyKey, unstartedFailureOutcome, type SafetyClass } from '../shared/durable-execution.js';
import { reconcileBootTasks, superviseAmbiguousTasks } from './boot-recovery.js';
import type { ProcessExecutionContext } from '../shared/activity.js';
import { durableCapabilityRefusal, NodeNegotiation } from '../shared/protocol-negotiation.js';
import { CheckpointAdmissionClosedError, checkpointControlFromEnv, processCheckpoint } from '../shared/checkpoint.js';

export type NodeBackend = Pick<DesktopCommanderAdapter,'start'|'close'|'listTools'|'manifest'|'callTool'>;
/** Production and isolated verification use the same executor. Injection is code-only, never a remote option. */
export async function runNode(createBackend: (registry: AdapterRegistry) => NodeBackend = registry => new NativeCompatibilityAdapter(registry)): Promise<void> {
loadLocalSecrets();
const config = loadNodeConfig();
const adapters = new AdapterRegistry();
const backend = createBackend(adapters);
const results = new ResultStore();
const taskStore = new NodeTaskStore();
const audit = new AuditLog();
let stopped = false;
let reconnectMs = 1000;
let activeSocket: WebSocket | null = null;
let gatewayAcknowledgedAt: string | null = null;
let runtimeStatusWrite: Promise<void> | undefined;
let runtimeStatusDirty = false;
// A v2 node remains usable through a historical v1 gateway for synchronous calls. Durable requests
// stay refused until the gateway explicitly admits v2 in the hello acknowledgement.
let negotiatedProtocol: ReachProtocolVersion = REACH_PROTOCOL_V1;
let negotiatedCapabilities: ProtocolReachCapability[] = [];
/**
 * Which credential to present next. A node can hold both a transport key and an enrollment token,
 * and only the gateway knows which one its record currently accepts.
 *
 * This exists because of a recovery that silently never completed: after an owner revokes a node,
 * forgets it and enrols it again, the node host still has the transport private key from before.
 * The gateway forgot the matching public key with the rest of the record, so every proof was
 * refused and the node retried that same refused proof forever -- online from the owner's point of
 * view, invisible to the gateway, with nothing in either log saying why. Alternating lets the node
 * find the credential that works. It cannot widen anything: the gateway still decides, so a node
 * that has completed migration is still refused when it offers a bearer token.
 */
let preferBearerCredential = false;
let lastStatusJson = '';

// Reconcile durable tasks before advertising execution readiness. The recovery pass preserves
// contradictory coordinator/process evidence and never replays an uncertain side effect.
const activeTasks = await taskStore.loadActiveTasks();
// Boot writes are decisive and run before readiness: tolerate lock contention instead of dying on it.
const BOOT_LOCK_PATIENCE_MS = 60_000;
const bootRecovery = await withLockPatience(BOOT_LOCK_PATIENCE_MS, () => reconcileBootTasks(taskStore, results));
await backend.start(config.allowedRoots);
await sweepExpiredPlans();
// Writer checkpoint participation is opt-in; without explicit configuration the gate stays IDLE.
await checkpointControlFromEnv('node', config.nodeId, stateDir());
console.log(`DEX//REACH node ${config.nodeId} started with ${backend.listTools().length} compatibility tools, ${activeTasks.length} durable active task(s), ${bootRecovery.length} boot reconciliation decision(s) (state dir ${stateDir()})`);

async function currentAccess(): Promise<AccessSnapshot> {
  return snapshot(await loadAccessState(config.nodeId));
}

function actorIdFor(actor: RequestActor | undefined): string {
  return `actor_${hashValue(actor ? { kind: actor.kind, clientId: actor.clientId } : { kind: 'unknown' }).slice(0, 24)}`;
}

function publishTaskEvent(taskId: string, kind: TaskProgressEvent['kind'], state: string, summary: string): void {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return;
  const event: TaskProgressEvent = { type: 'task_event', taskId, kind, state, summary: summary.replace(/[\r\n]+/g, ' ').slice(0, 240), at: new Date().toISOString() };
  activeSocket.send(JSON.stringify(event));
}

async function handleTaskControl(request: GatewayRequest): Promise<GatewayResponse> {
  const control = request.task;
  if (!control || control.action === 'start') throw new Error('invalid task control');
  if (negotiatedProtocol !== REACH_PROTOCOL_V2 || !negotiatedCapabilities.includes(REACH_DURABLE_TASK_CAPABILITY)) {
    throw durableCapabilityRefusal(config.nodeId, { version: negotiatedProtocol, capabilities: negotiatedCapabilities });
  }
  const access = await currentAccess();
  if (access.effectiveMode === 'off') throw new Error('NODE OWNER has disabled remote AI task controls; request refused locally');
  if (control.action === 'list') {
    if (!request.actor) throw new Error('task discovery requires authenticated actor');
    const limit = Math.max(1, Math.min(50, Number.isInteger(control.limit) ? control.limit! : 20));
    const owned = await taskStore.list({ nodeId: config.nodeId, actorId: actorIdFor(request.actor) });
    const terminals = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'RECONCILED']);
    // Show active work first, then recent terminal outcomes; no payloads, policies,
    // local paths, actor metadata or free-text summaries cross this interface.
    const ordered = [...owned.filter(task => !terminals.has(task.state)),
      ...owned.filter(task => terminals.has(task.state))];
    const visible: Array<{ taskId: string; nodeId: string; operation: string; state: string; updatedAtUtc: string }> = [];
    for (const candidate of ordered) {
      try {
        authorizeTaskControl(await loadAccessState(config.nodeId), request.actor, candidate.operation,
          config.profile, candidate.authority, candidate.policyHash);
      } catch { continue; }
      visible.push({ taskId: candidate.taskId, nodeId: candidate.nodeId, operation: candidate.operation,
        state: candidate.state, updatedAtUtc: candidate.updatedAtUtc });
      if (visible.length > limit) break;
    }
    return { type: 'response', id: request.id, ok: true,
      result: { nodeId: config.nodeId, tasks: visible.slice(0, limit), hasMore: visible.length > limit } };
  }
  const task = await taskStore.read(control.taskId);
  if (!task || task.actorId !== actorIdFor(request.actor) || task.nodeId !== config.nodeId) throw new Error('task unavailable or unauthorized');
  if (task.nodeId !== config.nodeId) throw new Error('task node binding mismatch');
  authorizeTaskControl(await loadAccessState(config.nodeId), request.actor, task.operation, config.profile, task.authority, task.policyHash);
  if (task.actorId !== actorIdFor(request.actor)) throw new Error('task ownership mismatch; the original actor must control this task');
  if (control.action === 'events') {
    if (!negotiatedCapabilities.includes('task_event_stream')) throw new Error('task_event_stream unavailable');
    return { type: 'response', id: request.id, ok: true, result: await taskStreamPage(new TaskEventLog(stateDir()), task.taskId, config.nodeId, task.state, control.cursor) };
  }
  if (control.action === 'get') return { type: 'response', id: request.id, ok: true, result: task };
  if (control.action === 'result') {
    if (task.state !== 'COMPLETED' || !task.resultRef || !task.resultHash) throw new Error(`task ${task.taskId} has no completed result (${task.state})`);
    return { type: 'response', id: request.id, ok: true, result: { task, result: await results.readValueForTask(task.resultRef, task.taskId, task.resultHash) } };
  }
  if (['COMPLETED', 'FAILED', 'CANCELLED', 'RECONCILED'].includes(task.state)) return { type: 'response', id: request.id, ok: true, result: task };
  if (task.state === 'RUNNING' || task.state === 'AMBIGUOUS') throw new Error('CANCELLATION_UNPROVEN: execution may continue; task state preserved');
  const cancelled = await taskStore.transition(task.taskId, 'CANCELLED', 'Task cancelled before execution by its owning actor.', ['ACCEPTED', 'PREPARING']);
  const coordinator = await coordinatedStatus();
  for (const ticket of coordinator.tickets) {
    if (ticket.taskId === task.taskId && ticket.attempt === (task.recoveryAttempt ?? task.attemptNumber)) await coordinatedCancel(ticket.id);
  }
  await discardPrivateReadDescriptor(taskStore.rootDir, cancelled.taskId).catch(() => undefined);
  return { type: 'response', id: request.id, ok: true, result: cancelled };
}

async function executeOperation(operation: string, args: Record<string, unknown>, actor: RequestActor | undefined, profile: ReachProfile, context: ProcessExecutionContext = {}): Promise<unknown> {
  // The node's configured profile is a standing constraint, evaluated here rather than through the
  // effective profile an authorization decision produced. READ-ONLY replaces that effective profile,
  // so reading the constraint from it would let READ-ONLY re-admit what workspace-safe refuses. Both
  // narrowings must apply; neither may widen the other.
  const profileBlocked = workspaceSafeOperationRefusal(config.profile, operation);
  if (profileBlocked) throw new Error(profileBlocked);
  // Every operation the node executes passes through here, including compatibility calls, which
  // nativeCall never sees. A request that names a secret an operation cannot inject is refused
  // rather than executed without it. The node's configured profile is used, not the effective one
  // an authorization produced, for the same reason as the line above: both narrowings must apply.
  const secretsBlocked = secretInjectionRefusal(operation, config.profile, args)
    ?? secretInjectionRefusal(operation, profile, args);
  if (secretsBlocked) throw new Error(secretsBlocked);
  if (operation === 'dc.call') {
    const tool = String(args.tool || '');
    const toolArgs = (args.arguments || {}) as Record<string, unknown>;
    // The registry, not the running adapter, decides what a remote client may name. An adapter that
    // starts offering a new tool cannot widen the surface, and a remote-blocked tool is absent
    // rather than merely refused, so probing cannot tell "blocked" from "not provided".
    const notProvided = remoteAdapterToolRefusal(adapters, tool);
    if (notProvided) throw new Error(notProvided);
    const toolBlocked = workspaceSafeToolRefusal(config.profile, tool);
    if (toolBlocked) throw new Error(toolBlocked);
    const blocked = toolGuard(tool, toolArgs, profile, config.allowedRoots);
    if (blocked) throw new Error(blocked);
    return backend.callTool(tool, toolArgs, context);
  }
  if (operation === 'dex.result.read') {
    return results.read(String(args.handle || ''), Number(args.offset || 0), Number(args.length || 65536));
  }
  if (operation === 'dex.trustReport') {
    return collectNodeTrustReport({
      nodeId: config.nodeId,
      profile: config.profile,
      allowedRoots: config.allowedRoots,
      gatewayWs: config.gatewayWs,
      tools: backend.listTools(),
      agentVersion: DEX_REACH_VERSION
    });
  }
  if (operation === 'dex.receipts.list') return listReceipts(config.nodeId, Number(args.limit || 20));
  if (operation === 'dex.capability.request') {
    const capabilities = Array.isArray(args.capabilities)
      ? args.capabilities.map(value => String(value) as ReachCapability)
      : typeof args.capability === 'string' ? [args.capability as ReachCapability] : [];
    const roots = Array.isArray(args.roots) ? args.roots.map(value => String(value)) : typeof args.root === 'string' ? [args.root] : [];
    return createCapabilityRequest(config.nodeId, {
      client: actor?.kind ?? 'other',
      capabilities,
      roots,
      durationMs: Number(args.durationMs || 0),
      maxUses: args.maxUses === undefined || args.maxUses === null ? null : Number(args.maxUses),
      justification: String(args.justification || ''),
      operation: typeof args.operation === 'string' ? args.operation : undefined
    });
  }
  if (workspaceWorkerEligible(operation, args)) {
    const delegated = await workspaceWorkerExecute(config.nodeId, operation, args, workspaceWorkerRootsHash(config.allowedRoots), context);
    if (delegated !== null) return delegated;
  }
  return nativeCall(config.nodeId, operation, args, config.allowedRoots, profile, context);
}

function identityCwdForPlan(args: Record<string, unknown>): string {
  const cwdCandidate = typeof args.cwd === 'string'
    ? args.cwd
    : typeof args.path === 'string'
      ? path.dirname(args.path)
      : defaultCwd(config.allowedRoots);
  if (!path.isAbsolute(cwdCandidate) || !pathAllowed(cwdCandidate, config.allowedRoots)) return defaultCwd(config.allowedRoots);
  return cwdCandidate;
}

async function checkpointForPlan(operation: string, args: Record<string, unknown>): Promise<string | null> {
  if (checkpointStrategyFor(operation) === 'none') return null;
  const cwdCandidate = identityCwdForPlan(args);
  try {
    return String((await createCheckpoint(cwdCandidate) as { id: string }).id);
  } catch {
    return null;
  }
}

async function buildPlan(actor: RequestActor | undefined, args: Record<string, unknown>): Promise<unknown> {
  const operation = String(args.operation || '');
  const targetArgs = (args.arguments || {}) as Record<string, unknown>;
  if (!plannableOperations().includes(operation)) throw new Error(`plan target must be ${plannableOperations().join(', ')}`);
  // Refuse at plan time rather than at commit time, so a workspace-safe node never issues a plan it
  // would not honour and never takes a checkpoint for one.
  const plannedBlocked = workspaceSafeOperationRefusal(config.profile, operation);
  if (plannedBlocked) throw new Error(plannedBlocked);
  if (operation === 'dc.call') {
    const plannedTool = workspaceSafeToolRefusal(config.profile, String(targetArgs.tool || ''));
    if (plannedTool) throw new Error(plannedTool);
  }
  const state = await loadAccessState(config.nodeId);
  const decision = authorizeOperation(state, actor, operation, config.profile, Date.now(), targetArgs);
  if (!decision.allowed) throw new Error(decision.reason);
  const fingerprint = await executionFingerprint(config.nodeId, identityCwdForPlan(targetArgs));
  const expectedIdentity = parseExecutionIdentityExpectation(args.expectedIdentity);
  assertExecutionIdentityExpectation(expectedIdentity, fingerprint);
  const checkpointId = await checkpointForPlan(operation, targetArgs);
  const plan = await createPlan({
    nodeId: config.nodeId,
    actor: actor ?? null,
    operation,
    args: targetArgs,
    policyHash: hashValue(state),
    checkpointId,
    fingerprint,
    fingerprintHash: executionIdentityHash(fingerprint)
  });
  return {
    id: plan.id,
    nodeId: plan.nodeId,
    operation: plan.operation,
    requestHash: plan.requestHash,
    policyHash: plan.policyHash,
    checkpointId: plan.checkpointId,
    expiresAt: plan.expiresAt,
    identityHash: plan.fingerprintHash,
    identity: plan.fingerprint
  };
}

async function commitPlan(actor: RequestActor | undefined, args: Record<string, unknown>, context: ProcessExecutionContext = {}): Promise<unknown> {
  const plan = await consumePlan(String(args.planId || ''));
  if (plan.nodeId !== config.nodeId) throw new Error('execution plan targets a different node');
  if ((plan.actor?.clientId || null) !== (actor?.clientId || null) || (plan.actor?.kind || null) !== (actor?.kind || null)) {
    throw new Error('execution plan belongs to a different client');
  }
  // A plan issued before the owner narrowed this node to workspace-safe is stale authority, not
  // grandfathered authority, so the commit is refused against the profile in force now.
  const commitBlocked = workspaceSafeOperationRefusal(config.profile, 'dex.commitPlan', plan.operation);
  if (commitBlocked) throw new Error(commitBlocked);
  if (plan.operation === 'dc.call') {
    const commitTool = workspaceSafeToolRefusal(config.profile, String((plan.args as Record<string, unknown>).tool || ''));
    if (commitTool) throw new Error(commitTool);
  }
  if (!plan.fingerprint || !plan.fingerprintHash) throw new Error('execution plan predates identity binding; create a new plan');
  if (executionIdentityHash(plan.fingerprint) !== plan.fingerprintHash) throw new Error('stored execution identity is inconsistent; create a new plan');
  const currentFingerprint = await executionFingerprint(config.nodeId, plan.fingerprint.cwd);
  assertExecutionIdentityStable(plan.fingerprint, currentFingerprint);
  const reservation = await reserveOperation(
    config.nodeId,
    actor,
    plan.operation,
    config.profile,
    plan.args,
    { expectedPolicyHash: plan.policyHash }
  );
  try {
    const value = await executeOperation(plan.operation, plan.args, actor, reservation.decision.effectiveProfile, context);
    // A committed plan whose process exited nonzero is a failed commit, never a completed one.
    assertProcessSucceeded(plan.operation, value);
    return {
      planId: plan.id,
      operation: plan.operation,
      requestHash: plan.requestHash,
      policyHash: plan.policyHash,
      checkpointId: plan.checkpointId,
      result: value
    };
  } finally {
    await releaseBudgetConcurrency(config.nodeId, reservation.budgetReservationId);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function coordinatorRequest(taskId: string, attempt: number, operation: string, safety: SafetyClass): WorkRequest {
  const access = safety === 'PURE_READ_IDEMPOTENT' ? 'read' : safety === 'DESTRUCTIVE' ? 'exclusive' : 'mutate';
  // Unknown-effect shell/process work is still bounded and repository-serialized, but must not be
  // classified as an impossible heavy bundle on small hosts: a 4-CPU runner has a 3-unit budget.
  // The operation's safety class controls replay/reconciliation; workload controls admission cost.
  const workload = access === 'read' ? 'light' : 'medium';
  return {
    executor: 'other', access, workload,
    ...(access === 'read' ? {} : { repositoryRoot: config.allowedRoots[0] }),
    phase: operation, taskId, attempt
  };
}

function startTaskHeartbeat(taskId: string, leaseId: string): NodeJS.Timeout {
  const timer = setInterval(() => {
    void (async () => {
      const alive = await coordinatedHeartbeat(leaseId).catch(() => false);
      if (alive) await taskStore.update(taskId, { status: 'RUNNING: coordinator and task heartbeat current.' }).catch(() => undefined);
      else await taskStore.update(taskId, { status: 'DEGRADED: coordinator heartbeat was not acknowledged; replay remains forbidden until reconciliation.' }).catch(() => undefined);
    })();
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

type AdmittedTaskExecution = {
  request: GatewayRequest;
  actor: RequestActor | undefined;
  trace: ReachTraceContext;
  started: number;
  policy: unknown;
  budgetReservationId: string | undefined;
  task: Awaited<ReturnType<typeof taskStore.create>>;
  taskSafety: SafetyClass;
  leaseId: string;
  heartbeatTimer: NodeJS.Timeout;
  effectiveProfile: ReachProfile;
  authorizeSpan: ReachTraceContext;
};

async function executeAdmittedTask(state: AdmittedTaskExecution): Promise<GatewayResponse> {
  const { request, actor, trace, started, task, taskSafety, effectiveProfile, authorizeSpan } = state;
  let leaseId: string | null = state.leaseId;
  let heartbeatTimer: NodeJS.Timeout | null = state.heartbeatTimer;
  let receiptCheckpoint: string | null = null;
  try {
    let value: unknown;
    try {
      const executionContext: ProcessExecutionContext = { taskId: task.taskId, attempt: task.recoveryAttempt ?? task.attemptNumber, phase: request.operation };
      if (request.operation === 'dex.plan') {
        value = await buildPlan(actor, request.args);
        receiptCheckpoint = (value as { checkpointId?: string | null }).checkpointId ?? null;
      } else if (request.operation === 'dex.commitPlan') {
        value = await commitPlan(actor, request.args, executionContext);
        receiptCheckpoint = (value as { checkpointId?: string | null }).checkpointId ?? null;
      } else {
        value = await executeOperation(request.operation, request.args, actor, effectiveProfile, executionContext);
      }
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      const released = await coordinatedRelease(leaseId).catch(() => ({ released: false, reason: 'coordinator release failed' }));
      if (!released.released) await taskStore.update(task.taskId, { status: `DEGRADED: coordinator lease release was not confirmed (${released.reason || 'unknown reason'}).` }).catch(() => undefined);
      leaseId = null;
    }
    const current = await taskStore.read(task.taskId);
    if (current?.state === 'CANCELLED') throw new Error(`task ${task.taskId} was cancelled before completion`);
    // A numeric nonzero process exit is FAILED with its evidence, not COMPLETED (ADR-0001).
    assertProcessSucceeded(request.operation, value);
    const stored = await results.boundWithReference(value, task.taskId);
    await taskStore.update(task.taskId, { resultRef: stored.metadata.handle, resultHash: stored.metadata.resultHash });
    await taskStore.transition(task.taskId, 'COMPLETED', 'Task completed with a persisted result reference.');
    publishTaskEvent(task.taskId, 'completed', 'COMPLETED', 'Task completed with a persisted result reference.');
    const durationMs = Date.now() - started;
    const executeSpan = childSpan(authorizeSpan);
    enqueueSpan({
      traceId: executeSpan.traceId, spanId: executeSpan.spanId, parentSpanId: executeSpan.parentSpanId,
      stage: request.operation === 'dex.plan' ? 'plan' : request.operation === 'dex.commitPlan' ? 'commit' : 'execute',
      at: new Date().toISOString(), operation: request.operation, nodeId: config.nodeId,
      taskId: task.taskId,
      actorKind: actor?.kind, ok: true, durationMs,
      requestHash: hashValue({ operation: request.operation, args: request.args }),
      ...(receiptCheckpoint ? { checkpointId: receiptCheckpoint } : {})
    });
    await audit.append({ at: new Date().toISOString(), source: 'node', nodeId: config.nodeId, actor, operation: request.operation, ok: true, durationMs, args: request.args });
    const receipt = await appendReceipt({ nodeId: config.nodeId, actor, operation: request.operation, args: request.args, ok: true, result: value, durationMs, policy: state.policy, checkpointId: receiptCheckpoint });
    const receiptSpan = childSpan(executeSpan);
    enqueueSpan({ traceId: receiptSpan.traceId, spanId: receiptSpan.spanId, parentSpanId: receiptSpan.parentSpanId, stage: 'receipt', at: new Date().toISOString(), operation: request.operation, nodeId: config.nodeId, taskId: task.taskId, actorKind: actor?.kind, ok: true, receiptId: receipt.receiptId });
    return { type: 'response', id: request.id, ok: true, result: value, traceId: trace.traceId };
  } catch (error) {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (leaseId) await coordinatedRelease(leaseId).catch(() => undefined);
    // A real nonzero exit is recorded as FAILED with its evidence. If that record cannot be written,
    // the conservative path applies: the task is not left in an unknown state or marked completed.
    const exitRecorded = error instanceof ProcessExitError ? await persistProcessExitFailure(taskStore, results, task.taskId, error).catch(() => null) : null;
    const failed = exitRecorded ?? await persistTaskFailure(taskStore, task.taskId, taskSafety, error, true);
    publishTaskEvent(task.taskId, failed.state === 'COMPLETED' ? 'completed' : 'failed', failed.state, 'Task outcome recorded; retrieve original task status.');
    const message = error instanceof Error ? error.message : String(error);
    const durationMs = Date.now() - started;
    const failSpan = childSpan(trace);
    enqueueSpan({ traceId: failSpan.traceId, spanId: failSpan.spanId, parentSpanId: failSpan.parentSpanId, stage: 'execute', at: new Date().toISOString(), operation: request.operation, nodeId: config.nodeId, taskId: task.taskId, actorKind: actor?.kind, ok: false, durationMs, outcome: 'refused' });
    await audit.append({ at: new Date().toISOString(), source: 'node', nodeId: config.nodeId, actor, operation: request.operation, ok: false, durationMs, args: request.args, error: message });
    const receipt = await appendReceipt({ nodeId: config.nodeId, actor, operation: request.operation, args: request.args, ok: false, error: message, durationMs, policy: state.policy }).catch(() => null);
    if (receipt) enqueueSpan({ traceId: failSpan.traceId, spanId: childSpan(failSpan).spanId, parentSpanId: failSpan.spanId, stage: 'receipt', at: new Date().toISOString(), operation: request.operation, nodeId: config.nodeId, taskId: task.taskId, actorKind: actor?.kind, ok: false, receiptId: receipt.receiptId });
    if (exitRecorded && error instanceof ProcessExitError) return { type: 'response', id: request.id, ok: false, error: message, result: error.outcome, traceId: trace.traceId };
    return { type: 'response', id: request.id, ok: false, error: message, traceId: trace.traceId };
  } finally {
    await releaseBudgetConcurrency(config.nodeId, state.budgetReservationId).catch(() => undefined);
    // Only a finished, persisted task may discard its private replay arguments.
    const final = await taskStore.read(task.taskId).catch(() => null);
    if (final && ['COMPLETED', 'FAILED', 'CANCELLED', 'RECONCILED'].includes(final.state)) {
      await discardPrivateReadDescriptor(taskStore.rootDir, task.taskId).catch(() => undefined);
    }
  }
}

async function handleRequest(request: GatewayRequest, options: { defer?: boolean; admissionDeadline?: number } = {}): Promise<GatewayResponse> {
  if (request.task?.action === 'get' || request.task?.action === 'result' || request.task?.action === 'cancel' || request.task?.action === 'events' || request.task?.action === 'list') {
    try { return await handleTaskControl(request); }
    catch (error) { return { type: 'response', id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }; }
  }
  if (request.task?.action === 'start') {
    if (negotiatedProtocol !== REACH_PROTOCOL_V2 || !negotiatedCapabilities.includes(REACH_DURABLE_TASK_CAPABILITY)) {
      return { type: 'response', id: request.id, ok: false, error: durableCapabilityRefusal(config.nodeId, { version: negotiatedProtocol, capabilities: negotiatedCapabilities }).message };
    }
    const start = request.task;
    try {
      await fs.mkdir(path.join(stateDir(), 'tasks'), { recursive: true, mode: 0o700 });
      return await withFileLock(path.join(stateDir(), 'tasks', 'admission.lock'), () => handleRequest({ ...request, operation: start.operation, args: start.args, task: undefined }, { defer: true, admissionDeadline: options.admissionDeadline }));
    } catch { return { type: 'response', id: request.id, ok: false, error: 'DURABLE_ADMISSION_UNAVAILABLE: no handle was delivered; execution outcome may be uncertain; reconcile using the original idempotency key' }; }
  }
  const started = Date.now();
  const actor = request.actor;
  let policy: unknown = null;
  let receiptCheckpoint: string | null = null;
  let budgetReservationId: string | undefined;
  let taskId: string | null = null;
  let taskSafety: SafetyClass | null = null;
  let leaseId: string | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let executionStarted = false;
  let continuationStarted = false;
  let reservation: Awaited<ReturnType<typeof reserveOperation>> | undefined;
  // Continue the caller's trace when it supplied a valid W3C context, otherwise start one here.
  // A malformed inbound header never fails the request and never propagates.
  const trace: ReachTraceContext = traceContextFrom({
    traceparent: typeof request.traceparent === 'string' ? request.traceparent : undefined,
    tracestate: typeof request.tracestate === 'string' ? request.tracestate : undefined
  });
  enqueueSpan({
    traceId: trace.traceId, spanId: trace.spanId, parentSpanId: trace.parentSpanId,
    stage: 'node', at: new Date().toISOString(), operation: request.operation,
    nodeId: config.nodeId, actorKind: actor?.kind
  });
  async function failRequest(error: unknown): Promise<GatewayResponse> {
    const message = error instanceof Error ? error.message : String(error);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    if (leaseId) {
      await coordinatedRelease(leaseId).catch(() => undefined);
      leaseId = null;
    }
    if (taskId && taskSafety) {
      try { await persistTaskFailure(taskStore, taskId, taskSafety, error, executionStarted); }
      catch { return { type: 'response', id: request.id, ok: false, error: 'TASK_EVIDENCE_PERSISTENCE_UNAVAILABLE: outcome unresolved; reconcile original task identity', traceId: trace.traceId }; }
    }
    const durationMs = Date.now() - started;
    const failSpan = childSpan(trace);
    enqueueSpan({
      traceId: failSpan.traceId, spanId: failSpan.spanId, parentSpanId: failSpan.parentSpanId,
      stage: 'execute', at: new Date().toISOString(), operation: request.operation,
      nodeId: config.nodeId, actorKind: actor?.kind, ok: false, durationMs,
      // Refusal classification only. The refusal message can quote a path or a command, so it is
      // deliberately not traced; the audit log already holds the redacted detail.
      outcome: 'refused'
    });
    await audit.append({
      at: new Date().toISOString(), source: 'node', nodeId: config.nodeId, actor,
      operation: request.operation, ok: false, durationMs, args: request.args, error: message
    });
    const receipt = await appendReceipt({
      nodeId: config.nodeId, actor, operation: request.operation, args: request.args, ok: false,
      error: message, durationMs, policy: policy ?? { unavailable: true }, checkpointId: receiptCheckpoint
    }).catch(() => null);
    if (receipt) {
      const receiptSpan = childSpan(failSpan);
      enqueueSpan({
        traceId: receiptSpan.traceId, spanId: receiptSpan.spanId, parentSpanId: receiptSpan.parentSpanId,
        stage: 'receipt', at: new Date().toISOString(), operation: request.operation,
        nodeId: config.nodeId, actorKind: actor?.kind, ok: false, receiptId: receipt.receiptId
      });
    }
    return { type: 'response', id: request.id, ok: false, error: taskId ? `${message}; task ${taskId}` : message, traceId: trace.traceId };
  }
  try {
    // Preauthorize against current owner state without consuming rolling budget or grant uses. This
    // lets a duplicate idempotent request attach to its existing task without charging a new slot.
    if (request.operation === 'dex.repoInfo' && request.args.inspection !== undefined) parseRepoInspection(request.args.inspection);
    const preauthorization = await reserveOperation(config.nodeId, actor, request.operation, config.profile, request.args, { reserveBudget: false, consumeGrant: false });
    const actorId = actorIdFor(actor);
    taskSafety = classifyOperationSafety(request.operation);
    const policyHash = hashValue(preauthorization.policy);
    const idempotency = deriveIdempotencyKey({
      actorId, nodeId: config.nodeId, operation: request.operation, args: request.args,
      policyHash,
      requestedKey: typeof request.args.idempotencyKey === 'string' ? request.args.idempotencyKey : undefined,
      requestId: request.id
    });
    const existing = (await taskStore.list({ idempotencyKey: idempotency.key }))[0];
    const duplicate = decideExistingTask({
      existing: existing ? { ...existing, summaryStatus: existing.summary.status } : undefined,
      actorId, nodeId: config.nodeId, operation: request.operation,
      payloadSha256: idempotency.payloadHash, policyHash
    });
    if (duplicate.kind === 'COLLISION') {
      throw new Error('IDEMPOTENCY_KEY_COLLISION_MISMATCH: existing task binding differs; refusing execution');
    }
    if (duplicate.kind === 'REFUSE_CORRUPT') {
      throw new Error(`task ${duplicate.task.taskId} has incomplete result binding; refusing recovery`);
    }
    if (options.defer && (duplicate.kind === 'RETURN_RESULT' || duplicate.kind === 'REFUSE_IN_FLIGHT')) {
      if (duplicate.kind === 'RETURN_RESULT') await results.readValueForTask(duplicate.task.resultRef!, duplicate.task.taskId, duplicate.task.resultHash!);
      return { type: 'response', id: request.id, ok: true, result: { taskId: duplicate.task.taskId, nodeId: config.nodeId, operation: request.operation, state: duplicate.task.state, durable: true }, traceId: trace.traceId };
    }
    if (duplicate.kind === 'RETURN_RESULT') {
      const recovered = await results.readValueForTask(duplicate.task.resultRef!, duplicate.task.taskId, duplicate.task.resultHash!);
      return { type: 'response', id: request.id, ok: true, result: recovered, traceId: trace.traceId };
    }
    if (duplicate.kind === 'REFUSE_AMBIGUOUS') {
      return { type: 'response', id: request.id, ok: false, error: `task ${duplicate.task.taskId} is AMBIGUOUS; reconciliation is required and replay is forbidden`, traceId: trace.traceId };
    }
    if (duplicate.kind === 'REFUSE_TERMINAL') {
      return { type: 'response', id: request.id, ok: false, error: `task ${duplicate.task.taskId} already ended as ${duplicate.task.state}: ${duplicate.task.summaryStatus || duplicate.task.state}`, traceId: trace.traceId };
    }
    if (duplicate.kind === 'REFUSE_IN_FLIGHT') {
      return { type: 'response', id: request.id, ok: false, error: `task ${duplicate.task.taskId} is already ${duplicate.task.state}; attach to the existing task`, traceId: trace.traceId };
    }
    // Queue acceptance consumes no budget or grant use. The final reservation is serialized
    // with owner policy updates after capacity admission, immediately before RUNNING.
    reservation = preauthorization;
    policy = preauthorization.policy;
    const authorizeSpan = childSpan(trace);
    enqueueSpan({
      traceId: authorizeSpan.traceId, spanId: authorizeSpan.spanId, parentSpanId: authorizeSpan.parentSpanId,
      stage: 'authorize', at: new Date().toISOString(), operation: request.operation,
      nodeId: config.nodeId, actorKind: actor?.kind, ok: true,
      policyHash: hashValue(reservation.policy)
    });
    const task = await taskStore.create({
      actorId, nodeId: config.nodeId, operation: request.operation,
      authority: { capabilities: requiredCapabilities(request.operation, request.args), paths: requestPaths(request.args) },
      idempotencyKey: idempotency.key, payloadSha256: idempotency.payloadHash,
      policyHash: hashValue(reservation.policy), attemptBudget: defaultAttemptBudget(taskSafety),
      safetyClass: taskSafety,
      mutationLevel: taskSafety === 'PURE_READ_IDEMPOTENT' ? 'NONE' : 'STATE_MUTATION',
      traceId: trace.traceId
    });
    taskId = task.taskId;
    // Persist a private, integrity-bound read descriptor before returning a durable handle.
    // Older tasks without this descriptor are never reconstructed or blindly replayed.
    if (options.defer && taskSafety === 'PURE_READ_IDEMPOTENT' && actor && isReplayableRead(request.operation)) {
      await savePrivateReadDescriptor(taskStore.rootDir, {
        schemaVersion: 1, taskId, nodeId: config.nodeId, actor,
        operation: request.operation, args: request.args,
        payloadSha256: idempotency.payloadHash, policyHash: task.policyHash!
      });
      if (!await loadVerifiedPrivateReadDescriptor(taskStore.rootDir, task)) throw new Error('private read descriptor readback failed');
    }
    await taskStore.transition(taskId, 'PREPARING', 'Task admitted on the selected node.');
    const runExecution = async (): Promise<GatewayResponse> => {
      leaseId = await acquireTaskAdmission(coordinatorRequest(taskId!, task.attemptNumber, request.operation, taskSafety!),
        waitingStatusWriter(taskStore, taskId!),
        options.defer ? performance.now() + MAX_ADMISSION_MS : options.admissionDeadline ?? performance.now() + MAX_ADMISSION_MS);
      // Waiting grants neither authority nor exemption from owner changes. Recheck before RUNNING.
      reservation = await reserveOperation(config.nodeId, actor, request.operation, config.profile, request.args,
        { expectedPolicyHash: task.policyHash });
      budgetReservationId = reservation.budgetReservationId;
      policy = reservation.policy;
      await taskStore.transition(taskId!, 'RUNNING', 'Task execution started with a coordinator lease.', ['PREPARING']);
      heartbeatTimer = startTaskHeartbeat(taskId!, leaseId);
      const execution: AdmittedTaskExecution = {
        request, actor, trace, started, policy, budgetReservationId, task,
        taskSafety: taskSafety!, leaseId, heartbeatTimer, effectiveProfile: reservation!.decision.effectiveProfile, authorizeSpan
      };
      executionStarted = true;
      return executeAdmittedTask(execution);
    };
    if (options.defer) {
      // Snapshot/event persistence is complete. Queue waiting belongs to this accepted task,
      // not the transport response. Losing this acknowledgement never authorizes replay.
      continuationStarted = true;
      const continuation = processCheckpoint().track(async () => {
        try { return await runExecution(); }
        catch (error) { return await failRequest(error); }
        finally { if (!executionStarted) await releaseBudgetConcurrency(config.nodeId, budgetReservationId).catch(() => undefined); }
      });
      void continuation.catch(() => console.error('TASK_CONTINUATION_UNRESOLVED: inspect original durable task'));
      return { type: 'response', id: request.id, ok: true, result: { taskId: task.taskId, nodeId: config.nodeId, operation: request.operation, state: 'PREPARING', durable: true }, traceId: trace.traceId };
    }
    return await runExecution();
  } catch (error) {
    return failRequest(error);
  } finally {
    if (!executionStarted && !continuationStarted) await releaseBudgetConcurrency(config.nodeId, budgetReservationId).catch(() => undefined);
  }
}

/**
 * Local-only boot replay. The original caller and transport are not required.
 * Only the boot classifier's RETRY_SAFE pure reads with verified private descriptors
 * may cross this boundary. Shell, mutations, unknown effects and legacy payloads do not.
 */
async function recoveryCoordinatorStatus() {
  try { return await coordinatedStatus({ requireDaemon: true }); }
  catch { throw new RecoveryCoordinatorUnavailableError('coordinator status temporarily unavailable'); }
}

async function resumeOneBootRead(taskId: string): Promise<void> {
  const task = await taskStore.read(taskId);
  if (!task || task.nodeId !== config.nodeId || task.safetyClass !== 'PURE_READ_IDEMPOTENT' ||
    !isReplayableRead(task.operation) || !['ACCEPTED', 'PREPARING', 'RUNNING'].includes(task.state)) return;
  // Enclose *all* early exits, not only the execution tail, so terminal refusals
  // never strand persisted private inputs after a boot recovery attempt.
  try {
  let descriptor;
  try { descriptor = await loadVerifiedPrivateReadDescriptor(taskStore.rootDir, task); }
  catch {
    const next = task.state === 'RUNNING' ? 'INPUT_REQUIRED' : task.state === 'PREPARING' ? 'FAILED' : 'CANCELLED';
    await taskStore.update(taskId, { state: next, failureClass: 'CORRUPT_STATE',
      status: 'Private read recovery evidence was invalid; owner review required. No replay.' });
    return;
  }
  if (!descriptor) {
    if (task.state === 'RUNNING') {
      await taskStore.update(taskId, { state: 'FAILED', failureClass: 'TRANSIENT_TRANSPORT',
        status: 'Interrupted read has no verified private descriptor; automatic replay refused.' });
    } else {
      await taskStore.update(taskId, { state: task.state === 'ACCEPTED' ? 'CANCELLED' : 'FAILED',
        failureClass: 'INVALID_INPUT', status: 'No private recovery descriptor for historical task; no replay.' });
    }
    return;
  }
  if (!task.policyHash || (task.state !== 'ACCEPTED' && (task.recoveryAttempt ?? task.attemptNumber) >= task.attemptBudget)) {
    const terminal = task.state === 'ACCEPTED' ? 'CANCELLED' : 'FAILED';
    await taskStore.update(taskId, { state: terminal, failureClass: 'DEADLINE_EXCEEDED',
      status: 'Safe read recovery budget or binding exhausted; no automatic replay.' });
    return;
  }

  // A changed owner policy is a refusal, not a reason to grant old authority.
  try {
    await reserveOperation(config.nodeId, descriptor.actor, task.operation, config.profile, descriptor.args,
      { expectedPolicyHash: task.policyHash, reserveBudget: false, consumeGrant: false });
  } catch {
    const terminal = task.state === 'ACCEPTED' ? 'CANCELLED' : 'FAILED';
    await taskStore.update(taskId, { state: terminal, failureClass: 'POLICY_CHANGED',
      status: 'Owner policy prevents automatic read recovery; original request not replayed.' });
    return;
  }

  // A queued ticket can outlive its node continuation. Cancel only the exact old
  // ticket; never replay when an existing lease or cancellation outcome is uncertain.
  // Wait for an old node's lease to disappear through the coordinator's own
  // normal release/reclaim path. Never force-release a lease or assume it expired.
  const waitUntil = Date.now() + 180_000;
  let status = await recoveryCoordinatorStatus();
  let waitingRecorded = false;
  while (status.leases.some(lease => lease.taskId === taskId)) {
    const current = await taskStore.read(taskId);
    if (!current || current.state !== task.state || current.policyHash !== task.policyHash) return;
    if (Date.now() >= waitUntil) {
      await taskStore.update(taskId, { state: bootReadStopState(task.state),
        failureClass: 'DEPENDENCY_WAIT',
        status: 'Old coordinator lease remained present; owner review required, no duplicate read.' });
      return;
    }
    if (!waitingRecorded) {
      await taskStore.update(taskId, { status: 'Waiting for old coordinator lease to release before safe read recovery.' });
      waitingRecorded = true;
    }
    await sleep(3000);
    status = await recoveryCoordinatorStatus();
  }
  const oldTickets = status.tickets.filter(ticket => ticket.taskId === taskId);
  for (const ticket of oldTickets) {
    if (ticket.attempt !== undefined && ticket.attempt !== (task.recoveryAttempt ?? task.attemptNumber)) {
      await taskStore.update(taskId, { status: 'Unexpected coordinator ticket attempt; read recovery refused.' });
      return;
    }
    let cancelled = false;
    try { cancelled = await coordinatedCancel(ticket.id, { requireDaemon: true }); }
    catch { throw new RecoveryCoordinatorUnavailableError('old ticket cancellation response unavailable'); }
    if (!cancelled) {
      // The ticket might have expired between the snapshot and cancellation.
      // Never guess: a subsequent bounded probe must observe it gone before replay.
      throw new RecoveryCoordinatorUnavailableError('old ticket cancellation not confirmed');
    }
  }
  // A cancellation response alone is not proof that no ticket or lease remains.
  const afterCancellation = await recoveryCoordinatorStatus();
  if (afterCancellation.tickets.some(ticket => ticket.taskId === taskId) ||
      afterCancellation.leases.some(lease => lease.taskId === taskId)) {
    await taskStore.update(taskId, { status: 'Coordinator still reports a ticket or lease; automatic replay refused.' });
    return;
  }

  const retryTask = await taskStore.reserveBootReadRetry(taskId, task.recoveryAttempt ?? task.attemptNumber);
  let leaseId: string | null = null;
  let budgetReservationId: string | undefined;
  let enteredExecution = false;
  try {
    leaseId = await acquireTaskAdmission(
      coordinatorRequest(retryTask.taskId, retryTask.recoveryAttempt ?? retryTask.attemptNumber, retryTask.operation, 'PURE_READ_IDEMPOTENT'),
      waitingStatusWriter(taskStore, taskId), performance.now() + MAX_ADMISSION_MS
    );
    const reservation = await reserveOperation(config.nodeId, descriptor.actor, task.operation, config.profile, descriptor.args,
      { expectedPolicyHash: retryTask.policyHash });
    budgetReservationId = reservation.budgetReservationId;
    await taskStore.transition(taskId, 'RUNNING', 'Automatic safe read recovery executing with verified identity and policy.', ['PREPARING']);
    const trace = traceContextFrom(retryTask.traceId ? {
      traceparent: '00-' + retryTask.traceId + '-' + crypto.randomBytes(8).toString('hex') + '-01'
    } : {});
    const request: GatewayRequest = {
      type: 'request', id: 'boot-' + taskId, operation: retryTask.operation,
      args: descriptor.args, actor: descriptor.actor
    };
    const heartbeatTimer = startTaskHeartbeat(taskId, leaseId);
    enteredExecution = true;
    await executeAdmittedTask({
      request, actor: descriptor.actor, trace, started: Date.now(), policy: reservation.policy,
      budgetReservationId, task: retryTask, taskSafety: 'PURE_READ_IDEMPOTENT',
      leaseId, heartbeatTimer, effectiveProfile: reservation.decision.effectiveProfile, authorizeSpan: childSpan(trace)
    });
  } catch (error) {
    if (leaseId && !enteredExecution) await coordinatedRelease(leaseId).catch(() => undefined);
    if (!enteredExecution) {
      await releaseBudgetConcurrency(config.nodeId, budgetReservationId).catch(() => undefined);
      await persistTaskFailure(taskStore, taskId, 'PURE_READ_IDEMPOTENT', error, false);
    } else {
      // An error after RUNNING is a read failure, never a fabricated successful result.
      await persistTaskFailure(taskStore, taskId, 'PURE_READ_IDEMPOTENT', error, true);
    }
  }
  } finally {
    const final = await taskStore.read(taskId).catch(() => null);
    // INPUT_REQUIRED is also a closed automatic-recovery boundary. Retain the
    // task/evidence history, never unnecessary private replay arguments.
    await discardPrivateReadIfClosed(taskStore.rootDir, final).catch(() => undefined);
  }
}

function publishRuntimeObservation(): Promise<void> {
  runtimeStatusDirty = true;
  if (runtimeStatusWrite) return runtimeStatusWrite;
  runtimeStatusWrite = (async () => {
    try {
      while (runtimeStatusDirty) {
        runtimeStatusDirty = false;
        const access = await currentAccess();
        const connected = activeSocket?.readyState === WebSocket.OPEN;
        await writeRuntimeStatus(config.nodeId, {
          pid: process.pid,
          connected,
          registeredAt: connected ? gatewayAcknowledgedAt : null,
          gateway: new URL(config.gatewayWs).origin,
          access,
          updatedAt: new Date().toISOString()
        });
      }
    } finally {
      runtimeStatusWrite = undefined;
    }
  })();
  return runtimeStatusWrite;
}

async function publishStatus(): Promise<void> {
  // Owner-local reachability must not go stale just because coordinator evidence is slow.
  await publishRuntimeObservation();
  const access = await currentAccess();
  const scheduler = redactWorkStatusForShare(await coordinatedStatus()) as SchedulerSnapshot;
  const json = JSON.stringify({ access, scheduler });
  const connected = activeSocket?.readyState === WebSocket.OPEN;
  if (json !== lastStatusJson && connected && activeSocket) {
    const status: NodeStatus = { type: 'status', access, scheduler };
    activeSocket.send(JSON.stringify(status));
  }
  lastStatusJson = json;
}

const statusTimer = setInterval(() => void processCheckpoint().skipWhileHeld(publishStatus).catch(() => undefined), 2000);
statusTimer.unref();
// Orphans of AMBIGUOUS tasks are observed, never re-run. This only refreshes or annotates; it never transitions.
const orphanSupervisorTimer = setInterval(() => void superviseAmbiguousTasks(taskStore).catch(() => undefined), 30_000);
const planSweepTimer = setInterval(() => void processCheckpoint().skipWhileHeld(sweepExpiredPlans).catch(() => undefined), 60_000);
planSweepTimer.unref();

async function connect(): Promise<void> {
  if (stopped) return;
  const url = new URL(config.gatewayWs);
  url.searchParams.set('nodeId', config.nodeId);
  const headers: Record<string, string> = {};
  const transport = preferBearerCredential ? null : await loadTransportKeys(config.nodeId);
  const credential: 'transport proof' | 'enrollment token' = transport ? 'transport proof' : 'enrollment token';
  if (transport) {
    const proof = signNodeProof(transport.privateKey, expectedProofDefaults(config.nodeId));
    headers.Authorization = encodeAuthorizationProof(proof);
  } else {
    headers.Authorization = `Bearer ${config.token}`;
  }
  const ws = new WebSocket(url, { headers, maxPayload: 1024 * 1024 });
  let opened = false;
  let negotiation: NodeNegotiation | null = null;
  let lastAliveAt = Date.now();
  ws.on('pong', () => { lastAliveAt = Date.now(); });

  ws.on('open', async () => {
    opened = true;
    // Remember what the gateway actually accepted, so a reconnect does not go back to a credential
    // already known to be refused and spend every retry on it.
    preferBearerCredential = credential === 'enrollment token';
    reconnectMs = 1000;
    lastAliveAt = Date.now();
    activeSocket = ws;
    gatewayAcknowledgedAt = null;
    negotiatedProtocol = REACH_PROTOCOL_V1;
    negotiatedCapabilities = [];
    lastStatusJson = '';
    const hello: NodeHello = {
      type: 'hello',
      protocolVersion: REACH_PROTOCOL_VERSION,
      protocolVersionSemantic: REACH_PROTOCOL_V2,
      supportedProtocols: [REACH_PROTOCOL_V2, REACH_PROTOCOL_V1],
      nodeId: config.nodeId,
      profile: config.profile,
      fingerprint: await executionFingerprint(config.nodeId),
      tools: backend.listTools(),
      allowedRoots: config.allowedRoots,
      agentVersion: DEX_REACH_VERSION,
      capabilities: { durable_tasks: true, task_event_stream: true, task_reconciliation: false, two_phase_plan: true },
      access: await currentAccess(),
      scheduler: redactWorkStatusForShare(await coordinatedStatus()) as SchedulerSnapshot
    };
    if (activeSocket !== ws || ws.readyState !== WebSocket.OPEN) return;
    negotiation = new NodeNegotiation(hello);
    ws.send(JSON.stringify(hello));
    void publishStatus().catch(() => undefined);
    console.log(`DEX//REACH node connected to ${url.origin} using its ${credential}`);
  });

  ws.on('message', async data => {
    if (activeSocket !== ws || ws.readyState !== WebSocket.OPEN || !negotiation) return;
    lastAliveAt = Date.now();
    let parsed: unknown;
    try { parsed = JSON.parse(data.toString()); } catch { return; }
    if (!parsed || typeof parsed !== 'object') return;
    if ((parsed as { type?: string }).type === 'hello_ack') {
      try {
        const admitted = negotiation.acknowledge(parsed);
        negotiatedProtocol = admitted.version;
        negotiatedCapabilities = admitted.capabilities;
        gatewayAcknowledgedAt = new Date().toISOString();
        void publishRuntimeObservation().catch(() => undefined);
      } catch { ws.close(1008, 'invalid protocol acknowledgement'); }
      return;
    }
    if ((parsed as { type?: string }).type !== 'request') return;
    negotiation.request();
    try {
      const admissionDeadline = performance.now() + boundedAdmissionMs((parsed as GatewayRequest).admissionBudgetMs);
      const response = await processCheckpoint().admit(() => handleRequest(parsed as GatewayRequest, { admissionDeadline }));
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(response));
    } catch (error) {
      if (error instanceof CheckpointAdmissionClosedError) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'response', id: (parsed as GatewayRequest).id, ok: false, error: error.message }));
        return;
      }
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'response', id: (parsed as GatewayRequest).id, ok: false, error: 'REQUEST_UNAVAILABLE: execution outcome may be uncertain' }));
    }
  });

  const heartbeat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (Date.now() - lastAliveAt > 12000) {
      ws.terminate();
      return;
    }
    ws.ping();
    ws.send(JSON.stringify({ type: 'heartbeat', at: Date.now() }));
  }, 5000);
  heartbeat.unref();

  ws.on('close', () => {
    clearInterval(heartbeat);
    negotiation?.close();
    if (activeSocket === ws) {
      activeSocket = null;
      gatewayAcknowledgedAt = null;
      negotiatedProtocol = REACH_PROTOCOL_V1;
      negotiatedCapabilities = [];
    }
    void publishStatus().catch(() => undefined);
    if (stopped) return;
    const delay = reconnectMs;
    reconnectMs = Math.min(reconnectMs * 2, 30000);
    if (!opened) {
      // Refused before the socket ever opened. The gateway does not say why -- deliberately, so a
      // prober learns nothing -- so the only thing this node can do is offer its other credential
      // next time and say plainly in its own log that it is doing so.
      preferBearerCredential = credential === 'transport proof';
      console.warn(`DEX//REACH gateway refused this node's ${credential}; retrying in ${delay}ms with its ${preferBearerCredential ? 'enrollment token' : 'transport proof'}. If that is also refused, the owner must re-enroll this node.`);
    } else {
      console.warn(`DEX//REACH gateway disconnected; reconnecting in ${delay}ms`);
    }
    setTimeout(() => void connect(), delay).unref();
  });
  ws.on('error', error => { console.error('DEX//REACH node websocket error:', error.message); });
}

async function shutdown(): Promise<void> {
  if (stopped) return;
  stopped = true;
  clearInterval(statusTimer);
  clearInterval(planSweepTimer);
  await Promise.all([backend.close(), flushTraces({ shutdown: true })]);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
await connect();
// A task's boot decision is read-only proof, never authority. The replay worker
// rechecks the current owner policy, exact old ticket, budget and task identity.
const retryableAtBoot = bootRecovery.filter(item => item.decision.kind === 'RETRY_SAFE' || item.decision.kind === 'WAIT_FOR_LEASE');
if (retryableAtBoot.length) {
  void processCheckpoint().track(async () => {
    for (const item of retryableAtBoot) {
      try { await retryCoordinatorRecovery(() => resumeOneBootRead(item.taskId)); }
      catch (error) {
        if (error instanceof RecoveryCoordinatorUnavailableError) {
          // Bounded read-only coordinator probes failed. No execution was
          // attempted through this path; preserve a truthful owner-visible stop.
          const pending = await taskStore.read(item.taskId).catch(() => null);
          if (pending && ['ACCEPTED', 'PREPARING', 'RUNNING'].includes(pending.state)) {
            const next = pending.state === 'ACCEPTED' ? 'CANCELLED' :
              pending.state === 'PREPARING' ? 'FAILED' : 'INPUT_REQUIRED';
            await taskStore.update(item.taskId, { state: next, failureClass: 'DEPENDENCY_WAIT',
              status: 'Coordinator remained unavailable after bounded recovery probes; no replay occurred.' });
            await discardPrivateReadDescriptor(taskStore.rootDir, item.taskId).catch(() => undefined);
          }
        }
        console.error('BOOT_READ_RECOVERY_BLOCKED: inspect task status and original identity');
      }
    }
  }).catch(() => console.error('BOOT_READ_RECOVERY_UNRESOLVED: inspect durable task state'));
}

}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await runNode();
