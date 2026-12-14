/** Experimental exchange format, separate from the planned common schema 0.3. */
export type Evidence = { fileId: string; line: number; endLine: number; start?: number; end?: number };
export type Node = {
  id: string; kind: string; label: string; projectId: string; fileId: string;
  line: number; endLine: number; detail?: string; conditions?: string[];
  meta?: Record<string, any>;
};
export type Edge = {
  id: string; from: string; to: string; kind: string; label: string;
  evidence: Evidence[]; condition?: string; resolution: 'static' | 'candidate'; contextId?: string;
};
export type SourceFile = { id: string; projectId: string; path: string; hash: string; text: string };
export type Invocation = { frameId?: string; framePath?: string[]; scopeNodeId?: string };
export type TraceItem = Invocation & { nodeId: string; depth: number; conditions: string[]; binding?: string; role?: string; value?: string };
export type BusinessOutcome = 'success' | 'rejected' | 'waiting' | 'exception' | 'returned' | 'unknown';
export type BusinessItem = Invocation & { id?: string; kind: string; label: string; detail?: string; nodeIds: string[]; eventHandoff?: { sourceNodeId: string; listenerNodeId: string }; componentEventId?: string; conditions: string[]; values?: { field: string; value: string }[]; resolution?: 'static' | 'candidate'; order: number; branch: 'conditional' | 'exception'; status?: number; outcome?: BusinessOutcome; outcomeDetail?: string };
export type BusinessPath = { id: string; outcome: BusinessOutcome; label: string; conditions: string[]; terminalItemId: string; itemIds: string[]; nodeIds: string[]; scopeNodeId?: string; resolution?: 'static' | 'candidate'; detail?: string; truncated: boolean };
export type Effect = { nodeId: string; resource: string; projectId: string; operation: string; write: boolean; fields: { field: string; value: unknown }[]; conditions: string[] };
export type FieldHistory = { stepId: string; nodeIds: string[]; before: string; value: string; conditional: boolean; readsPrevious: boolean };
export type AvailabilityStatus = 'available' | 'blocked' | 'unknown';
export type AvailabilityCheckStatus = 'satisfied' | 'blocked' | 'unknown';
export type EventAvailability = { initial: AvailabilityStatus; status: AvailabilityStatus; complete: false;
  checks: { kind: 'visible' | 'enabled' | 'container-open'; expression: string; nodeId: string; value: string; status: AvailabilityCheckStatus;
    history: { stepId: string; nodeIds: string[]; before: string; value: string; beforeStatus: AvailabilityCheckStatus; status: AvailabilityCheckStatus; conditional: boolean }[] }[] };
export type ResultHandoffCoverage = { complete: false; truncated: boolean; budget: { origins: number; depth: number; values: number; fields: number; transfers: number } };
export type ComponentEventHandoff = { id: string; event: string; sourceNodeId?: string; listenerNodeId: string; useNodeId: string; sourceComponentFileId: string; listenerComponentFileId: string; conditions: string[]; payload: { field: string; value: string }[]; targetNodeIds: string[]; truncated: boolean };
export type ResultHandoffEndpoint = { scenarioId: string; stepId: string; requestNodeId: string; requestNumber: number; routeId?: string; routeScenarioId?: string; routeStepId?: string; conditions: string[] };
/** A captured storage occurrence. Explicit model declarations do not prove live database identity. */
export type ResultObjectSource = { id: string; stepId: string; nodeId: string; projectId: string; resource: string; operation: string; path: string[];
  modelNodeId?: string; operationId?: string; collection?: boolean; identityChanged?: boolean; identityDeleted?: boolean; keyValues?: { attribute: string; value: string; known: boolean }[] };
export type ObjectKeyStatus = 'key-matched-candidate' | 'conditional-key' | 'incomplete-key' | 'conflicting-key' | 'schema-unverified' | 'different-model' | 'unverified';
export type ObjectKeyLink = { source: ResultObjectSource; modelNodeId?: string; status: ObjectKeyStatus; detail: string; declarationNotes: string[]; complete: false; databaseIdentity: 'unverified'; truncated: boolean;
  keys: { kind: 'primary' | 'unique'; name?: string; nodeIds: string[]; status: ObjectKeyStatus; reason?: string;
    fields: { attribute: string; column?: string; nullable: boolean; status: 'matched' | 'missing' | 'conflicting' | 'conditional' | 'unverified'; targetPaths: string[][] }[] }[] };
export type ObjectConsumption = { complete: false; truncated: boolean;
  keyBudget?: { attributes: number; constraints: number; fields: number; checks: number };
  budget: { uses: number; fields: number; depth: number; values: number; checks: number };
  uses: (Invocation & { nodeId: string; projectId: string; resource: string; operation: string; conditions: string[]; viaNodeId?: string; truncated: boolean;
    objectLinks?: ObjectKeyLink[]; operationId?: string;
    selectors: { path: string[]; value: string; known: boolean }[];
    fields: { sourcePath: string[]; targetPath: string[]; storagePath: string[]; role: 'selector' | 'write' | 'receiver'; value: string; known: boolean; conditional: boolean; sourceObject?: ResultObjectSource;
      identity: { status: 'unverified' | 'different-resource' | 'conflicting-constraints' | 'same-resource-candidate'; detail: string } }[] })[] };
/** Identity is a result occurrence in one analysis context, never a database primary key. */
export type ResultHandoff = { id: string; source: ResultHandoffEndpoint & { id: string; responseNodeId: string; status?: number }; target: ResultHandoffEndpoint;
  fields: { sourcePath: string[]; targetPath: string[]; value: string; known: boolean; conditional: boolean; sourceObject?: ResultObjectSource }[];
  consumption?: ObjectConsumption;
  resolution: 'candidate'; complete: false; truncated: boolean; caveat: string };
export type ObjectProcessCoverage = { complete: false; truncated: boolean; checks: number;
  budget: { events: number; fields: number; processes: number; items: number; checks: number } };
/** One bounded replay history; fromEventId denotes a local candidate, never persistent identity. */
export type ObjectProcess = { id: string; scenarioId: string; stepId: string; source: ResultObjectSource;
  complete: false; databaseIdentity: 'unverified'; truncated: boolean;
  items: (Invocation & { id: string; stepId: string; scenarioId: string; nodeId: string; projectId: string; modelNodeId?: string;
    resource: string; operation: string; conditions: string[]; awaited: boolean; receiverId?: string; recordId?: string;
    changesKey?: boolean; writesUnknown?: boolean; writes: { field: string; value: string; known: boolean }[];
    status: 'origin' | 'candidate' | 'instance' | 'requery' | 'key-change' | 'delete' | 'unknown-write' | 'condition-gap' | 'unordered' | 'after-break' | 'requery-after-break' | 'unlinked' | 'truncated';
    detail: string; fromEventId?: string; boundary?: 'key-change' | 'delete' | 'unordered'; boundaryDetail?: string;
    keyStatus?: ObjectKeyStatus; keyDetail?: string; selectors?: { path: string[]; value: string; known: boolean }[]; truncated?: boolean })[] };
/** Bounded Promise settlements; HTTP connections remain candidates. */
export type AsyncFlow = { calls: (Invocation & { id: string; requestNodeId: string; requestNumber: number; client: 'axios' | 'unverified'; policy: 'axios-default' | 'unknown'; conditions: string[];
  clientProcessing?: { status: 'modeled' | 'unknown'; reasons: string[]; registrations: { registrationOrder: number; nodeId?: string; fulfilledNodeId?: string; rejectedNodeId?: string }[]; budget: { interceptors: number } };
  results: { id: string; responseNodeId?: string; responseFrameId?: string; status?: number; settlement: 'fulfilled' | 'rejected'; conditions: string[];
    clientResults?: { settlement: 'fulfilled' | 'rejected'; value: string; conditions: string[] }[];
    observers: { mode: 'await' | 'then' | 'catch' | 'finally'; nodeId?: string }[];
    continuations: { nodeId: string; order: number; frameId?: string; stage: string; conditions: string[] }[] }[] })[];
  coverage: { complete: false; truncated: boolean; checks: number; branches: number;
    budget: { variants: number; branches: number; calls: number; evidence: number; checks: number } } };
export type Step = { id: string; label: string; description: string; trigger: string; nodeIds: string[]; conditions: string[]; trace: TraceItem[]; effects: Effect[]; notes: string[]; after: string[]; truncated: boolean;
  eventId?: string; availability?: EventAvailability;
  componentEventHandoffs?: ComponentEventHandoff[];
  resultHandoffCoverage?: ResultHandoffCoverage;
  objectProcessCoverage?: ObjectProcessCoverage;
  asyncFlow?: AsyncFlow;
  /** Optional in historical preview reports. Alternatives remain distinct query contexts. */
  business?: { items: BusinessItem[]; summary: string; complete: false; paths?: BusinessPath[];
    pathCoverage?: { complete: false; truncated: boolean; budget: { paths: number; itemsPerPath: number; checks: number }; checks: number } }; alternativeOf?: string;
  continuity?: { previousStepId: string; previousStepIds?: string[]; fields: { fieldId: string; label: string; value: string; nodeIds: string[]; sourceStepIds?: string[]; history?: FieldHistory[] }[]; complete: false };
};
export type ProcessDestination = { id: string; kind: 'request' | 'registers' | 'state-condition' | 'result-handoff';
  scenarioId: string; stepId: string; sourceNodeIds: string[]; targetNodeIds: string[]; conditions: string[]; label: string; caveat?: string; handoffId?: string; sourceFrameId?: string; sourceOrder?: number; truncated: boolean };
/** Reading projection, not a complete workflow or a proof of runtime order. */
export type SceneBusinessProcess = { complete: false; truncated: boolean; actions: {
  stepId: string; priorStepIds: string[]; objectProcessIds: string[]; destinations: ProcessDestination[];
  outcomes: { pathId: string; objectEvidence: { processId: string; eventId: string }[]; destinationIds: string[] }[];
  coverage: { complete: false; truncated: boolean; unavailable: string[]; checks: number;
    budget: { paths: number; objectRefs: number; destinations: number; checks: number } };
}[] };
export type Scenario = { id: string; title: string; projectId: string; fileId: string; entryFileId?: string; pageFileId?: string; componentPath?: string[]; primaryStepId?: string; entryIds: string[]; steps: Step[]; relatedIds: string[]; kind: 'interaction' | 'route' | 'trigger' | 'event-listener';
  businessProcess?: SceneBusinessProcess;
  continuityCoverage?: { complete: false; budget: { priorEvents: number; sequences: number }; checked: number; truncated: boolean } };
export type Integration = { from: string; to: string; fromStepId?: string; toStepId?: string; kind: 'request' | 'registers' | 'state-condition'; label: string; nodeIds: string[]; conditions?: string[]; caveat?: string };
export type Report = {
  schemaVersion: 'codecartia-preview/1'; snapshotId: string; createdAt: string; origin: 'static';
  /** Optional for older preview reports; comparison must label missing scope as unknown. */
  comparisonScope?: { analyzerVersion: string; entries: string[]; connections: string[]; apiPrefix: string };
  /** Missing on older reports: freshness must retain unknown scan scope. */
  sourceScanVersion?: string;
  projects: { id: string; name: string; root: string; frameworks: Record<string,string> }[];
  files: SourceFile[]; nodes: Node[]; edges: Edge[]; scenarios: Scenario[]; integrations: Integration[];
  resultHandoffs?: ResultHandoff[];
  objectProcesses?: ObjectProcess[];
  resources: { resource: string; projectId: string; readers: { scenarioId: string; nodeIds: string[] }[]; writers: { scenarioId: string; nodeIds: string[] }[] }[];
  connections: { from: string; to: string; basePath: string }[];
  diagnostics: { code: string; message: string; fileId?: string; line?: number }[];
  coverage: { complete: false; supported: string[]; limitations: string[]; files: number; durationMs: number };
};

/** One read-only observation of registered roots, never a replacement analysis report. */
export type SourceFreshness = {
  snapshotId: string; startedAt: string; checkedAt: string;
  scope: 'matched' | 'unknown'; status: 'changed' | 'unchanged' | 'unknown';
  files: { projectId: string; path: string; fileId: string | null; snapshotHash: string | null; diskHash: string | null;
    status: 'added' | 'modified' | 'deleted' | 'unchanged' | 'unknown'; reason: string | null }[];
  summary: { added: number; modified: number; deleted: number; unchanged: number; unknown: number };
  issues: { projectId: string; path: string; reason: string }[];
  checkExecution: { complete: boolean; budget: { files: number; entries: number; bytes: number; depth: number; durationMs: number };
    usage: { files: number; entries: number; bytes: number; durationMs: number }; stoppedBy: ('files' | 'entries' | 'bytes' | 'depth' | 'durationMs')[] };
  limitations: string[];
};

/** Read-only query projection; does not change the preview report schema. */
export type ImpactTarget = { kind: 'node'; nodeId: string } | { kind: 'file'; fileId: string } | { kind: 'line'; fileId: string; line: number } | { kind: 'lines'; fileId: string; lines: number[] };
export type ImpactProof = { nodeId: string; seedNodeId: string; nodeIds: string[]; edgeIds: string[]; contextId: string | null; candidate: boolean; conditions: string[] };
export type ImpactResult = {
  snapshotId: string; target: ImpactTarget; mode: 'recorded-dependencies'; changeKind: 'potentially-affected'; seedCount: number;
  steps: {
    scenarioId: string; stepId: string; projectId: string; analysisTruncated: boolean; matchedNodeIds: string[];
    reasons: (ImpactProof & { kind: 'membership' | 'dependency' | 'candidate-dependency'; occurrences: { conditions: string[]; binding?: string; role?: string }[] })[];
  }[];
  dependencies: ImpactProof[];
  dependentFiles: { fileId: string; path: { nodeId: string; fromFileId: string; toFileId: string; kind: 'import' | 'component' }[] }[];
  queryExecution: { complete: boolean; stoppedBy: ('states' | 'edges' | 'matches' | 'depth')[]; budget: { states: number; edges: number; matches: number; depth: number }; usage: { states: number; edges: number; matches: number } };
  coverage: { complete: false; unsupportedRelationKinds: string[]; analysisTruncatedSteps: number; limitations: string[] };
};

export type SnapshotSummary = Pick<Report, 'snapshotId' | 'createdAt' | 'schemaVersion' | 'origin'> & {
  projects: { id: string; root: string; name: string }[]; fileCount: number; scenarioCount: number;
};
export type SnapshotFileRef = { snapshotId: string; fileId: string };
export type SnapshotFileChange = {
  key: string; projectId: string; path: string; kind: 'added' | 'removed' | 'modified';
  before: SnapshotFileRef | null; after: SnapshotFileRef | null;
};
export type SnapshotComparison = {
  beforeSnapshotId: string; afterSnapshotId: string; files: SnapshotFileChange[];
  summary: { added: number; removed: number; modified: number; unchanged: number };
  coverage: { complete: false; diffEnumeration: 'captured-files'; scope: 'matched' | 'unknown'; limitations: string[] };
};
export type SnapshotFileImpact = { before: ImpactResult | null; after: ImpactResult | null };

/** Exact captured line text/terminators. Line alignment is not symbol identity mapping. */
export type SourceDiffLine = { line: number; text: string; ending: 'lf' | 'crlf' | 'none' };
export type SourceLineDiff = {
  summary: { added: number; removed: number; unchanged: number } | null;
  hunks: { before: { startLine: number; endLine: number } | null; after: { startLine: number; endLine: number } | null;
    rows: { kind: 'equal' | 'change'; before: SourceDiffLine | null; after: SourceDiffLine | null }[] }[];
  collapsedEqualLines: number | null;
  queryExecution: { complete: boolean; stoppedBy: ('characters' | 'lines' | 'work' | 'traceCells')[];
    budget: { characters: number; lines: number; work: number; traceCells: number };
    usage: { characters: number; lines: number; work: number; traceCells: number } };
};

/** Each side deduplicates its own scenarios/steps; no cross-snapshot identity mapping. */
export type SnapshotImpactSide = {
  snapshotId: string;
  files: { key: string; fileId: string | null; status: 'absent' | 'not-queried' | 'complete' | 'partial'; stepCount: number | null; queryExecution: ImpactResult['queryExecution'] | null }[];
  scenarios: { scenarioId: string; projectId: string; changeKeys: string[]; steps: {
    stepId: string; analysisTruncated: boolean;
    contributions: { key: string; fileId: string; queryComplete: boolean; matchedNodeIds: string[]; reasons: ImpactResult['steps'][number]['reasons'] }[];
  }[] }[];
  summary: { scenarioCount: number; stepCount: number; capturedFiles: number; queriedFiles: number; completedFiles: number; partialFiles: number; unqueriedFiles: number; absentFiles: number; analysisTruncatedSteps: number };
  queryExecution: { complete: boolean; stoppedBy: ('files' | 'states' | 'edges' | 'matches' | 'depth')[]; budget: ImpactResult['queryExecution']['budget'] & { files: number }; usage: ImpactResult['queryExecution']['usage'] & { files: number } };
};
export type SnapshotImpactSummary = {
  beforeSnapshotId: string; afterSnapshotId: string; fileCount: number; changeKind: 'potentially-affected';
  before: SnapshotImpactSide; after: SnapshotImpactSide;
  coverage: { complete: false; scope: 'matched' | 'unknown'; limitations: string[] };
};

/** Portable export of an accepted summary; source excerpts are bounded independently. */
export type ImpactExportExcerpt = {
  fileId: string; line: number; endLine: number;
  lines: (SourceDiffLine & { clipped: boolean })[];
  limitedBy: ('unavailable' | 'lines' | 'line-characters' | 'excerpt-budget')[];
};
export type SnapshotImpactExport = {
  schemaVersion: 'codecartia-impact-export/1'; generatedAt: string; changeKind: 'potentially-affected'; scope: 'all-comparison-files';
  comparison: SnapshotComparison; impact: SnapshotImpactSummary; limitations: string[];
  evidencePolicy: { characters: number; excerptLines: number; lineCharacters: number; excerptCharacters: number; excerptCharactersUsed: number; limitedExcerpts: number };
  snapshots: Record<'before' | 'after', {
    snapshotId: string; createdAt: string | null; schemaVersion: Report['schemaVersion']; origin: 'static';
    comparisonScope: Report['comparisonScope'] | null; projects: Report['projects']; analysisCoverage: Report['coverage'] | null; diagnostics: Report['diagnostics'];
    files: (Omit<SourceFile, 'text' | 'hash'> & { hash: string | null })[];
    nodes: (Pick<Node, 'id' | 'kind' | 'label' | 'projectId' | 'fileId' | 'line' | 'endLine'> & { detail: string; conditions: string[]; excerpt: ImpactExportExcerpt })[];
    edges: (Omit<Edge, 'evidence' | 'condition' | 'contextId'> & { evidence: ImpactExportExcerpt[]; condition: string | null; contextId: string | null })[];
    scenarios: { id: string; title: string; projectId: string; kind: Scenario['kind'] | null; steps: Pick<Step, 'id' | 'label' | 'description' | 'trigger' | 'conditions' | 'notes'>[] }[];
  }>;
};
export type ImpactExportFile = { filename: string; mimeType: string; text: string };

/** Shared extraction protocol. Parser modules export extract(ctx), synchronous.
 * ctx.files: SourceFile[], ctx.ts: trusted TypeScript library.
 * ctx.addNode({kind,label,fileId,line,endLine,detail?,conditions?,meta?}): Node (fills id/projectId).
 * ctx.addEdge(fromId,toId,kind,label,evidence?,condition?,resolution?): Edge.
 * ctx.diagnostic(code,message,fileId?,line?): void.
 * ctx.resolveFile(fromFileId, importSpecifier): SourceFile|undefined (local ESM/CJS/@ alias only).
 * ctx.nodes/edges arrays are shared. Each adapter works on the same captured text, never executes input.
 * Metadata for cross-adapter composition:
 * function nodes: meta.symbol, meta.exports?:string[], meta.calls?: {callee,args,line,endLine}[]
 * import nodes: meta.local, meta.imported, meta.targetFileId, meta.namespace
 * http-request nodes: meta.method, meta.path
 * route nodes: meta.method, meta.path, meta.fullPath?, meta.handlerId?
 * ui-event/lifecycle nodes: meta.handler (expression), meta.componentFileId?, meta.bindings?
 * component nodes: meta.componentFileId, meta.props (name -> expression), meta.ref
 * form-field nodes: meta.model, meta.inputType, meta.options?
 * storage nodes: meta.resource, meta.operation
 * All extra adapter metadata is allowed but must be documented in its README.
 */
