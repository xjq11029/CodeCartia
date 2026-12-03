/** Experimental exchange format, separate from the planned common schema 0.3. */
export type Evidence = { fileId: string; line: number; endLine: number; start?: number; end?: number };
export type Node = {
  id: string; kind: string; label: string; projectId: string; fileId: string;
  line: number; endLine: number; detail?: string; conditions?: string[];
  meta?: Record<string, any>;
};
export type Edge = {
  id: string; from: string; to: string; kind: string; label: string;
  evidence: Evidence[]; condition?: string; resolution: 'static' | 'candidate';
};
export type SourceFile = { id: string; projectId: string; path: string; hash: string; text: string };
export type Step = { id: string; label: string; description: string; trigger: string; nodeIds: string[]; conditions: string[] };
export type Scenario = { id: string; title: string; projectId: string; fileId: string; entryIds: string[]; steps: Step[]; relatedIds: string[] };
export type Report = {
  schemaVersion: 'codecartia-preview/1'; snapshotId: string; createdAt: string; origin: 'static';
  projects: { id: string; name: string; root: string; frameworks: Record<string,string> }[];
  files: SourceFile[]; nodes: Node[]; edges: Edge[]; scenarios: Scenario[];
  diagnostics: { code: string; message: string; fileId?: string; line?: number }[];
  coverage: { complete: false; supported: string[]; limitations: string[]; files: number; durationMs: number };
};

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
