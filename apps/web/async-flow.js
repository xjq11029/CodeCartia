export function asyncFlowView(report, scene, step, ui, path) {
  const { el, button, limit, more, viewCode } = ui;
  if (!step.asyncFlow) return path ? null : el('p', { class: 'section-note' }, '此历史报告未记录异步结果与调用方衔接，需重新分析后查看。');
  const terminal = path && step.business?.items.find(item => item.id === path.terminalItemId);
  const calls = step.asyncFlow.calls.map(call => ({ ...call, results: path ? call.results.filter(result =>
    path.nodeIds.includes(result.responseNodeId) && result.responseFrameId === terminal?.frameId) : call.results })).filter(call => !path || call.results.length);
  if (!calls.length) return null;
  const nodes = new Map(report.nodes.map(node => [node.id, node]));
  const code = (label, id) => id && step.nodeIds.includes(id) && button(label, () => viewCode(scene.id, step.id, id), 'button text');
  const key = `async-${step.id}-${path?.id || 'all'}`;
  return el('section', { class: 'business-handoff', 'aria-label': path ? '此结果的调用方处理' : '异步结果与调用方处理' },
    el('h3', {}, path ? '此结果的调用方处理' : '异步结果与调用方处理'),
    el('p', { class: 'section-note' }, '按本次请求分别阅读正常继续、拒绝处理和收尾。接口匹配仍为候选；HTTP 成功响应与业务完成分别判断。'),
    step.asyncFlow.coverage.truncated && el('p', { class: 'notice-box' }, '异步结果或后续依据仅部分展开，未列出的处理仍未知。'),
    calls.slice(0, limit(key, 4)).map(call => {
      const resultKey = `${key}-${call.id}`;
      return el('details', { class: 'business-action', 'data-disclosure': resultKey },
        el('summary', {}, `请求 #${call.requestNumber} · ${nodes.get(call.requestNodeId)?.label || '接口请求'} · ${call.results.length} 项结果`),
        code('查看请求代码', call.requestNodeId),
        call.policy === 'unknown' && el('p', { class: 'notice-box' }, '客户端配置、包装器或拦截器未核验；正常返回与拒绝均保留可能，字段值和返回形状仍未知。'),
        call.clientProcessing?.status === 'unknown' && call.clientProcessing.reasons.map(reason => el('p', { class: 'section-note' }, `客户端处理未确定：${reason}`)),
        call.clientProcessing?.registrations?.length > 0 && el('details', { class: 'business-action' },
          el('summary', {}, call.clientProcessing.status === 'modeled' ? '客户端响应处理' : '已登记的响应拦截器（执行顺序未核验）'),
          call.clientProcessing.registrations.map(registration => el('div', { class: 'async-evidence' },
            el('strong', {}, `登记项 ${registration.registrationOrder} · ${nodes.get(registration.nodeId)?.label || '响应拦截器'}`),
            code('查看拦截器登记代码', registration.nodeId),
            code('查看拦截器成功处理代码', registration.fulfilledNodeId),
            code('查看拦截器拒绝处理代码', registration.rejectedNodeId)))),
        !call.results.length && el('p', {}, '未取得可定位的接口响应，无法把后续处理归到具体结果。'),
        call.results.slice(0, limit(resultKey, 4)).map(result => {
          const evidenceKey = `${resultKey}-${result.id}`, seen = new Set();
          const rows = result.continuations.filter(row => {
            const node = nodes.get(row.nodeId), id = `${row.nodeId}:${row.frameId}:${row.stage}`;
            if (!node || ['function', 'storage-model', 'storage-key', 'route'].includes(node.kind) || seen.has(id)) return false;
            seen.add(id); return true;
          });
          return el('article', { class: 'business-action' },
            el('strong', {}, `HTTP ${result.status ?? '状态未知'} → ${result.settlement === 'fulfilled' ? '正常返回' : 'Promise 拒绝'}`),
            result.status === 202 && el('p', { class: 'notice-box' }, '已接受处理，调用方可以继续；后台业务是否完成仍未知。'),
            result.clientResults?.length > 0 && el('details', { class: 'business-action' },
              el('summary', {}, '客户端处理后结果'),
              result.clientResults.map(item => el('div', { class: 'async-evidence' },
                el('strong', {}, item.settlement === 'fulfilled' ? '处理后正常返回' : '处理后转为 Promise 拒绝'),
                el('p', {}, item.value),
                item.conditions.map(condition => el('p', { class: 'section-note' }, condition))))),
            !result.observers.length && el('p', { class: 'notice-box' }, '未记录等待或已解析的结果处理；调用方后续语句不能当作此请求完成后的行为。'),
            result.observers.length > 0 && el('p', {}, `已记录：${[...new Set(result.observers.map(item => item.mode))].join('、')}`),
            code('查看接口结果代码', result.responseNodeId),
            el('details', {}, el('summary', {}, '结果条件'), result.conditions.map(condition => el('p', {}, condition))),
            rows.slice(0, limit(evidenceKey, 5)).map(row => el('div', { class: 'async-evidence' },
              el('strong', {}, row.stage),
              el('p', {}, nodes.get(row.nodeId).label),
              code('查看调用方处理代码', row.nodeId),
              el('details', {}, el('summary', {}, '处理条件'), row.conditions.map(condition => el('p', {}, condition))))),
            result.observers.length > 0 && !rows.length && el('p', { class: 'section-note' }, '此结果尚无可定位的后续处理语句；可能继续传播或没有展开到处理代码。'),
            more(evidenceKey, rows.length, 5, '项后续依据'));
        }), more(resultKey, call.results.length, 4, '项异步结果'));
    }), more(key, calls.length, 4, '次请求'));
}
