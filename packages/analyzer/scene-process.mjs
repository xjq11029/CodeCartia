// Scenario-level reading references stay in the original step and invocation.
// Destinations never imply that another entry has actually executed.
export const SCENE_PROCESS_BUDGET = Object.freeze({ paths: 48, objectRefs: 96, destinations: 48, checks: 16000 });
const group = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
const occurrence = (nodeId, frameId, conditions) => JSON.stringify([nodeId, frameId, conditions]);

export function buildSceneProcesses(ctx) {
  const owners = new Map(ctx.scenarios.flatMap(scene => scene.steps.map(step => [step.id, { scene, step, nodes: new Set(step.nodeIds) }])));
  const processes = new Map(), destinations = new Map();
  for (const process of ctx.objectProcesses || []) group(processes, process.stepId, process);
  for (const edge of ctx.integrations || []) {
    const source = owners.get(edge.fromStepId), target = owners.get(edge.toStepId);
    const data = { kind: edge.kind, from: edge.from, to: edge.to, toStepId: edge.toStepId,
      sourceNodeIds: edge.nodeIds.filter(id => source?.nodes.has(id)),
      targetNodeIds: edge.nodeIds.filter(id => target?.nodes.has(id)),
      conditions: edge.conditions || [], label: edge.label, caveat: edge.caveat };
    if (['request', 'registers'].includes(edge.kind)) {
      const occurrences = source?.step.trace.map((item, order) => ({ ...item, order })).filter(item => data.sourceNodeIds.includes(item.nodeId)) || [];
      for (const item of occurrences) group(destinations, edge.fromStepId, { ...data, sourceNodeIds: [item.nodeId], conditions: item.conditions, sourceFrameId: item.frameId, sourceOrder: item.order });
      if (!occurrences.length) group(destinations, edge.fromStepId, { ...data, sourceNodeIds: [] });
    } else group(destinations, edge.fromStepId, data);
  }
  for (const transfer of ctx.resultHandoffs || []) group(destinations, transfer.source.stepId, {
    kind: 'result-handoff', from: transfer.source.scenarioId, to: transfer.target.scenarioId, toStepId: transfer.target.stepId,
    sourceNodeIds: [transfer.source.responseNodeId], targetNodeIds: [transfer.target.requestNodeId],
    conditions: [...new Set([...transfer.source.conditions, ...transfer.target.conditions])],
    label: '返回字段进入后续请求（已记录的可选操作上下文）', caveat: transfer.caveat, handoffId: transfer.id, truncated: transfer.truncated
  });

  for (const scene of ctx.scenarios) {
    const actions = [];
    for (const step of scene.steps) {
      const coverage = { complete: false, truncated: Boolean(step.truncated || step.business?.pathCoverage?.truncated || step.objectProcessCoverage?.truncated || step.resultHandoffCoverage?.truncated || step.asyncFlow?.coverage.truncated),
        checks: 0, budget: { ...SCENE_PROCESS_BUDGET }, unavailable: [] };
      const spend = () => {
        if (coverage.checks < SCENE_PROCESS_BUDGET.checks) { coverage.checks++; return true; }
        coverage.truncated = true; return false;
      };
      const action = { stepId: step.id, priorStepIds: [], outcomes: [], objectProcessIds: [], destinations: [], coverage };
      const missing = reason => { if (!coverage.unavailable.includes(reason)) coverage.unavailable.push(reason); };
      for (const id of step.continuity?.previousStepIds || (step.continuity ? [step.continuity.previousStepId] : [])) {
        if (owners.get(id)?.scene.id === scene.id) action.priorStepIds.push(id);
        else missing('前序操作依据缺失');
      }
      if (!step.business?.paths) missing('结果分支未记录');
      if (!ctx.objectProcesses) missing('对象过程未记录');
      if (!ctx.resultHandoffs) missing('结果交接未记录');
      const seen = new Set();
      for (const target of destinations.get(step.id) || []) {
        if (!spend()) break;
        const owner = owners.get(target.toStepId);
        if (target.from !== scene.id || owner?.scene.id !== target.to || !target.sourceNodeIds.length || !target.targetNodeIds.length
          || !target.sourceNodeIds.every(id => owners.get(step.id).nodes.has(id)) || !target.targetNodeIds.every(id => owner.nodes.has(id))) {
          missing('部分结果去向缺少准确步骤或源码依据'); continue;
        }
        const key = JSON.stringify([target.kind, target.toStepId, target.sourceNodeIds, target.conditions, target.handoffId, target.sourceFrameId, target.sourceOrder]);
        if (seen.has(key)) continue;
        seen.add(key);
        if (action.destinations.length >= SCENE_PROCESS_BUDGET.destinations) { coverage.truncated = true; break; }
        action.destinations.push({ id: `destination:${step.id}:${action.destinations.length}`, kind: target.kind,
          scenarioId: target.to, stepId: target.toStepId, sourceNodeIds: target.sourceNodeIds, targetNodeIds: target.targetNodeIds,
          conditions: target.conditions, label: target.label, caveat: target.caveat, handoffId: target.handoffId,
          sourceFrameId: target.sourceFrameId, sourceOrder: target.sourceOrder, truncated: Boolean(target.truncated) });
        coverage.truncated ||= Boolean(target.truncated);
      }
      const items = new Map((step.business?.items || []).map(item => [item.id, item]));
      const events = new Map();
      for (const process of processes.get(step.id) || []) {
        if (process.scenarioId !== scene.id) { missing('对象过程所属场景不符'); continue; }
        action.objectProcessIds.push(process.id);
        coverage.truncated ||= process.truncated;
        for (const event of process.items) {
          if (!spend()) break;
          // Earlier actions stay in the full process, not attributed to a later
          // response merely because they operate on the same model.
          if (event.stepId !== step.id || !event.frameId) continue;
          const key = occurrence(event.nodeId, event.frameId, event.conditions);
          if (!events.has(key)) events.set(key, new Map());
          const repeated = events.get(key).get(process.id);
          if (repeated) repeated.ambiguous = true;
          else events.get(key).set(process.id, { processId: process.id, event, ambiguous: false });
        }
      }
      let refs = 0;
      for (const path of step.business?.paths || []) {
        if (!spend()) break;
        if (action.outcomes.length >= SCENE_PROCESS_BUDGET.paths) { coverage.truncated = true; break; }
        const terminal = items.get(path.terminalItemId);
        coverage.truncated ||= Boolean(path.truncated);
        if (!terminal || !path.nodeIds.length || !path.nodeIds.every(id => owners.get(step.id).nodes.has(id))) { missing('部分结果缺少当前步骤源码'); continue; }
        const outcome = { pathId: path.id, objectEvidence: [], destinationIds: [] }, matched = new Set();
        itemsLoop: for (const itemId of path.itemIds) {
          if (!spend()) break;
          const item = items.get(itemId);
          if (!item?.frameId || !terminal.frameId || !item.framePath?.includes(terminal.frameId) || item.order > terminal.order
            || !item.conditions.every(condition => path.conditions.includes(condition))) continue;
          for (const nodeId of item.nodeIds) for (const entry of events.get(occurrence(nodeId, item.frameId, item.conditions))?.values() || []) {
            if (!spend()) break itemsLoop;
            const key = `${entry.processId}:${entry.event.id}`;
            if (matched.has(key)) continue;
            // Repeated facts within one invocation lack an exact occurrence
            // mapping (e.g. summarized loops), so retain that uncertainty.
            if (entry.ambiguous) { missing('同次调用中的重复对象操作无法准确归入结果'); continue; }
            if (refs >= SCENE_PROCESS_BUDGET.objectRefs) { coverage.truncated = true; break itemsLoop; }
            refs++; matched.add(key);
            outcome.objectEvidence.push({ processId: entry.processId, eventId: entry.event.id });
          }
        }
        // Only registration results point at their registered entry. HTTP and
        // state matches remain action-level links, never attached to refusals.
        if (path.outcome === 'waiting' && terminal.kind === 'wait') {
          for (const target of action.destinations) {
            if (!spend()) break;
            if (target.kind === 'registers' && target.sourceFrameId === terminal.frameId && target.sourceOrder === terminal.order
              && target.sourceNodeIds.some(id => path.nodeIds.includes(id))) outcome.destinationIds.push(target.id);
          }
        }
        action.outcomes.push(outcome);
      }
      actions.push(action);
    }
    scene.businessProcess = { complete: false, actions, truncated: Boolean(scene.continuityCoverage?.truncated || actions.some(action => action.coverage.truncated)) };
  }
}
