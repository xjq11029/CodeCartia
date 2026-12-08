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
export type TraceItem = { nodeId: string; depth: number; conditions: string[]; binding?: string; role?: string };
export type Effect = { nodeId: string; resource: string; projectId: string; operation: string; write: boolean; fields: { field: string; value: unknown }[]; conditions: string[] };
export type Step = { id: string; label: string; description: string; trigger: string; nodeIds: string[]; conditions: string[]; trace: TraceItem[]; effects: Effect[]; notes: string[]; after: string[]; truncated: boolean };
export type Scenario = { id: string; title: string; projectId: string; fileId: string; entryIds: string[]; steps: Step[]; relatedIds: string[]; kind: 'interaction' | 'route' | 'trigger' | 'event-listener' };
export type Integration = { from: string; to: string; kind: 'request' | 'registers' | 'state-condition'; label: string; nodeIds: string[]; conditions?: string[]; caveat?: string };
export type Report = {
  schemaVersion: 'codecartia-preview/1'; snapshotId: string; createdAt: string; origin: 'static';
  /** Optional for older preview reports; comparison must label missing scope as unknown. */
  comparisonScope?: { analyzerVersion: string; entries: string[]; connections: string[]; apiPrefix: string };
  projects: { id: string; name: string; root: string; frameworks: Record<string,string> }[];
  files: SourceFile[]; nodes: Node[]; edges: Edge[]; scenarios: Scenario[]; integrations: Integration[];
  resources: { resource: string; projectId: string; readers: { scenarioId: string; nodeIds: string[] }[]; writers: { scenarioId: string; nodeIds: string[] }[] }[];
  connections: { from: string; to: string; basePath: string }[];
  diagnostics: { code: string; message: string; fileId?: string; line?: number }[];
  coverage: { complete: false; supported: string[]; limitations: string[]; files: number; durationMs: number };
};

/** Read-only query projection; does not change the preview report schema. */
export type ImpactTarget = { kind: 'node'; nodeId: string } | { kind: 'file'; fileId: string } | { kind: 'line'; fileId: string; line: number };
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
