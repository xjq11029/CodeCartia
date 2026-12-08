// Result branches describe source-level outcomes, never runtime completion.
export const OUTCOME_BUDGET = Object.freeze({ paths: 48, itemsPerPath: 80, checks: 16000 });

export function describeOutcomes(items, analysisTruncated = false) {
  const paths = [];
  let checks = 0, truncated = analysisTruncated;
  // Routine helper returns must not consume the budget before later refusals
  // or responses in the same step have a chance to be shown.
  const terminals = items.filter(item => item.outcome).sort((a, b) => Number(a.outcome === 'returned') - Number(b.outcome === 'returned'));
  for (const terminal of terminals) {
    if (paths.length >= OUTCOME_BUDGET.paths || checks >= OUTCOME_BUDGET.checks) { truncated = true; break; }
    const itemIds = [];
    let limited = false;
    for (const item of items) {
      if (++checks > OUTCOME_BUDGET.checks) { limited = true; break; }
      if (item.id === terminal.id || item.order > terminal.order || item.outcome || ['rule', 'input'].includes(item.kind)) continue;
      // Conditions alone cannot identify an invocation of a shared helper.
      if (!terminal.frameId || !(item.framePath || []).includes(terminal.frameId)) continue;
      if (!item.conditions.every(condition => terminal.conditions.includes(condition))) continue;
      if (itemIds.length >= OUTCOME_BUDGET.itemsPerPath) { limited = true; break; }
      itemIds.push(item.id);
    }
    truncated ||= limited;
    paths.push({ id: `path:${terminal.id}`, outcome: terminal.outcome, label: terminal.label,
      conditions: [...terminal.conditions], terminalItemId: terminal.id, itemIds,
      nodeIds: [...terminal.nodeIds], resolution: terminal.resolution, scopeNodeId: terminal.scopeNodeId,
      detail: terminal.outcomeDetail, truncated: limited });
  }
  return { paths, pathCoverage: { complete: false, truncated, budget: { ...OUTCOME_BUDGET }, checks: Math.min(checks, OUTCOME_BUDGET.checks) } };
}

export function httpOutcome(status) {
  if (status === 202) return { outcome: 'waiting', outcomeDetail: 'HTTP 202 表示已接受处理；后续任务完成情况仍需独立依据。' };
  if (status >= 200 && status < 300) return { outcome: 'success', outcomeDetail: '这里只确认代码返回成功类 HTTP 状态；响应字段、业务是否完成及调用方处理仍需核对。' };
  if (status >= 400 && status < 500) return { outcome: 'rejected', outcomeDetail: '请求返回 4xx；拒绝原因以响应内容和分支条件为准，不自动推断为权限拒绝。' };
  if (status >= 500 && status < 600) return { outcome: 'exception', outcomeDetail: '代码返回服务端错误状态；不代表异常未被处理或此前写入已回滚。' };
  return { outcome: 'unknown', outcomeDetail: '状态未知或不属于上述类别；不推断业务成功或拒绝。' };
}
