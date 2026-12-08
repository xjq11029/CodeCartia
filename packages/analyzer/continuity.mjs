// Enumerate optional histories; never infer that the user performed them.
export const CONTINUITY_BUDGET = Object.freeze({ priorEvents: 2, sequences: 36 });

export function* interactionSequences(choices, targets, initialChoices = choices) {
  for (const choice of initialChoices) for (const target of targets) yield { choices: [choice], target };
  // A newly enabled selection is useful even if its later click remains blocked.
  for (const first of initialChoices) for (const second of choices.filter(choice => !initialChoices.includes(choice))) yield { choices: [first], target: second };
  for (const first of initialChoices) for (const second of choices) for (const target of targets) yield { choices: [first, second], target };
}

export const availabilityStatus = checks => checks.some(check => check.status === 'blocked') ? 'blocked' : checks.some(check => check.status === 'unknown') ? 'unknown' : 'available';

export function describeAvailability(eventId, initial, current, history = []) {
  return { initial: initial.status, status: current.status, complete: false,
    checks: current.checks.map(({ reads, ...check }, index) => ({ ...check, history: history.flatMap(action => {
      const before = action.beforeAvailability.get(eventId).checks[index], after = action.afterAvailability.get(eventId).checks[index];
      if (before.value === after.value && before.status === after.status) return [];
      const keys = [...after.reads].filter(key => action.result.changed.has(key));
      const nodeIds = [...new Set(keys.flatMap(key => [...(action.result.writeEvidence.get(key) || [])]))];
      return nodeIds.length ? [{ stepId: action.result.id, nodeIds, before: before.value, value: after.value, beforeStatus: before.status, status: after.status, conditional: !keys.some(key => action.result.written.has(key)) }] : [];
    }) })) };
}

export const availabilityChanged = availability => availability.checks.some(check => check.history.length);

// Field identity comes from the component's binding and tracked object slots.
// Accessing an ancestor to overwrite a leaf is not consumption of that leaf.
export function describeContinuity(history, target) {
  const fields = [];
  for (const field of history.at(-1)?.after || []) {
    if (!target.reads.has(field.slot)) continue;
    const changes = [];
    let sources = [];
    for (const action of history) {
      const after = action.after.find(item => item.fieldId === field.fieldId);
      const before = action.before.find(item => item.fieldId === field.fieldId);
      const keys = [...(after?.reads || [])].filter(key => action.result.changed.has(key));
      const nodeIds = [...new Set(keys.flatMap(key => [...(action.result.writeEvidence.get(key) || [])]))];
      if (!nodeIds.length) continue;
      const conditional = !keys.some(key => action.result.written.has(key));
      const change = { stepId: action.result.id, nodeIds, before: before?.value || '未知', value: after.value, conditional, readsPrevious: action.result.reads.has(before?.slot) };
      changes.push(change);
      sources = conditional ? [...sources, change] : [change];
    }
    if (changes.length) fields.push({ fieldId: field.fieldId, label: field.label, value: field.value,
      nodeIds: [...new Set(sources.flatMap(source => source.nodeIds))], sourceStepIds: sources.map(source => source.stepId), history: changes });
  }
  return { previousStepId: history.at(-1).result.id, previousStepIds: history.map(action => action.result.id), fields, complete: false };
}
